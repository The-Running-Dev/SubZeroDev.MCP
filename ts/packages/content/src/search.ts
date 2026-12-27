// BM25 over sections, as contract/spec/search.md writes it.

import type { Bundle } from './bundle.ts';

// Scripts written without spaces between words: each character is its own token. Some accents used
// with Latin letters belong to these scripts too, and an accent is never a token of its own.
const spaceless = '(?!\\p{M})[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}]';
const word = '[\\p{L}\\p{M}\\p{N}]';
// A longer run is split. An unbounded repeat overflows the stack on a run of millions.
const longestToken = 256;
const run = (characters: string) => `(?:(?!${spaceless})${characters}){1,${longestToken}}`;
const tokenPattern = new RegExp(`(?=${word})${spaceless}|${run(word)}`, 'gu');
// The text as written. A symbol can stand for letters: NFKC makes `㎞` into `km`.
const writtenPattern = new RegExp(`${spaceless}|${run('[\\p{L}\\p{M}\\p{N}\\p{So}]')}`, 'gu');

// NFKC sorts a run of combining marks in quadratic time. No language writes this many together.
const marks = '[\\p{M}\\uFF9E\\uFF9F]';
const longMarks = new RegExp(`${marks}{31}`, 'u');
const isMark = new RegExp(marks, 'u');

function cutMarks(text: string): string {
  if (!longMarks.test(text)) return text;
  let kept = '';
  let count = 0;
  for (const character of text) {
    count = isMark.test(character) ? count + 1 : 0;
    if (count <= 30) kept += character;
  }
  return kept;
}

const normalize = (text: string) => cutMarks(text).normalize('NFKC').toLowerCase();

export const tokenize = (text: string): string[] => normalize(text).match(tokenPattern) ?? [];

export interface SearchHit {
  sourceId: string;
  documentId: string;
  /** The position of the section in its document. */
  section: number;
}

/** Ranks the sections of the bundles given, and only those, best first. */
export type Search = (bundles: readonly Bundle[], query: string) => SearchHit[];

interface Index {
  sections: { documentId: string; section: number; length: number }[];
  /** Token to the sections whose headings or text hold it, as pairs of section position and count. */
  postings: Map<string, [number, number][]>;
  /** Token to the documents whose title holds it: their first section, their sections and the count. */
  titles: Map<string, [first: number, sections: number, count: number][]>;
  length: number;
}

const indexes = new WeakMap<Bundle, Index>();

const countsOf = (tokens: string[]) => {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
};

function post<T>(into: Map<string, T[]>, token: string, value: T): void {
  const held = into.get(token);
  if (held) held.push(value);
  else into.set(token, [value]);
}

/** Builds the index of a bundle, once. A host calls it when it loads a snapshot. */
export function indexBundle(bundle: Bundle): Index {
  const known = indexes.get(bundle);
  if (known) return known;
  const index: Index = { sections: [], postings: new Map(), titles: new Map(), length: 0 };
  for (const document of bundle.documents.values()) {
    // Every section holds the title. It is read once, however many sections there are.
    const title = tokenize(document.title);
    for (const [token, count] of countsOf(title)) {
      post(index.titles, token, [index.sections.length, document.sections.length, count]);
    }
    document.sections.forEach(({ headingPath, text }, section) => {
      // The outermost heading is often the title again.
      const headings = headingPath[0] === document.title ? headingPath.slice(1) : headingPath;
      const tokens = [...headings, text].flatMap(tokenize);
      const at = index.sections.length;
      const length = title.length + tokens.length;
      index.sections.push({ documentId: document.documentId, section, length });
      index.length += length;
      for (const [token, count] of countsOf(tokens)) post(index.postings, token, [at, count]);
    });
  }
  indexes.set(bundle, index);
  return index;
}

/** The sections that hold a token, and how often each does. */
function holding({ postings, titles }: Index, token: string): Map<number, number> {
  const counts = new Map(postings.get(token));
  for (const [first, sections, count] of titles.get(token) ?? []) {
    for (let at = first; at < first + sections; at++) counts.set(at, (counts.get(at) ?? 0) + count);
  }
  return counts;
}

const k1 = 1.2;
const b = 0.75;
// UTF-16 code unit order, never a language's.
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export const bm25Search: Search = (bundles, query) => {
  const searched = bundles.map((bundle) => ({ bundle, index: indexBundle(bundle) }));
  const total = searched.reduce((sum, { index }) => sum + index.sections.length, 0);
  const average = searched.reduce((sum, { index }) => sum + index.length, 0) / total;
  const scores = searched.map(() => new Map<number, number>());

  for (const token of new Set(tokenize(query))) {
    const counts = searched.map(({ index }) => holding(index, token));
    const found = counts.reduce((sum, held) => sum + held.size, 0);
    if (!found) continue;
    const idf = Math.log(1 + (total - found + 0.5) / (found + 0.5));
    searched.forEach(({ index }, which) => {
      for (const [at, count] of counts[which]!) {
        const norm = 1 - b + (b * index.sections[at]!.length) / average;
        const score = (idf * count * (k1 + 1)) / (count + k1 * norm);
        scores[which]!.set(at, (scores[which]!.get(at) ?? 0) + score);
      }
    });
  }

  return searched
    .flatMap(({ bundle, index }, which) =>
      [...scores[which]!].map(([at, score]) => {
        const { documentId, section } = index.sections[at]!;
        return { score: Math.round(score * 1e6), sourceId: bundle.sourceId, documentId, section };
      }),
    )
    .sort(
      (left, right) =>
        right.score - left.score ||
        compare(left.sourceId, right.sourceId) ||
        compare(left.documentId, right.documentId) ||
        left.section - right.section,
    )
    .map(({ score: _, ...hit }) => hit);
};

const excerptLength = 240;
const lead = 80;

/** The index `count` code points before `at`, or the start. */
function back(text: string, at: number, count: number): number {
  for (; count > 0 && at > 0; count--) {
    at -= at > 1 && text.codePointAt(at - 2)! > 0xffff ? 2 : 1;
  }
  return at;
}

/** The index `count` code points after `at`, or the end. */
function forward(text: string, at: number, count: number): number {
  for (; count > 0 && at < text.length; count--) at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  return at;
}

/** At most 240 code points of `text` around the first word of the query, on one line. */
export function excerpt(text: string, query: string): { excerpt: string; truncated: boolean } {
  const wanted = new Set(tokenize(query));
  let start = 0;
  for (const match of text.matchAll(writtenPattern)) {
    if (tokenize(match[0]).some((token) => wanted.has(token))) {
      start = match.index;
      break;
    }
  }
  // Only the text around the word is walked: a section can be millions of characters.
  const end = forward(text, back(text, start, lead), excerptLength);
  const from = back(text, end, excerptLength);
  return {
    excerpt: text.slice(from, end).replaceAll('\n', ' '),
    truncated: from > 0 || end < text.length,
  };
}
