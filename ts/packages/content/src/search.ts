// BM25 over sections, as contract/spec/search.md writes it.

import type { Bundle, Section } from './bundle.ts';

// Scripts written without spaces between words: each character is its own token. Some accents used
// with Latin letters belong to these scripts too, and an accent is never a token of its own.
const spaceless = '(?!\\p{M})[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}]';
const word = '[\\p{L}\\p{M}\\p{N}]';
// A longer run is split. An unbounded repeat overflows the stack on a run of millions.
const longestToken = 256;
const run = (characters: string) => `(?:(?!${spaceless})${characters}){1,${longestToken}}`;
const tokenPattern = new RegExp(`(?=${word})${spaceless}|${run(word)}`, 'gu');

// NFKC sorts a run of combining marks in quadratic time. No language writes this many together.
const marks = '[\\p{M}\\uFF9E\\uFF9F]';
const longMarks = new RegExp(`${marks}{31}`, 'u');
const isMark = new RegExp(marks, 'u');

// The text as written. A kana keeps the marks written after it, which NFKC composes with it, and a
// symbol can stand for letters: NFKC makes `㎞` into `km`, and the two currency signs named here.
const writtenPattern = new RegExp(
  `${spaceless}${marks}{0,30}|${run('[\\p{L}\\p{M}\\p{N}\\p{So}\\u20A8\\uFDFC]')}`,
  'gu',
);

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

// Each token of a query costs a pass over the sections that hold it.
const mostQueryTokens = 64;

/** The tokens of a query that count: its first 64 distinct ones. */
const queryTokens = (query: string) => [...new Set(tokenize(query))].slice(0, mostQueryTokens);

export interface SearchHit {
  sourceId: string;
  documentId: string;
  /** The position of the section in its document. */
  section: number;
}

/** Ranks the sections of the bundles given, and only those, best first. */
export type Search = (bundles: readonly Bundle[], query: string) => SearchHit[];

/**
 * The index of a bundle. Documents that share a file share its sections, so a file is indexed once:
 * the cost of an index follows what a bundle downloads, not how often it names a file. Here a
 * "section" is one of a file and a "place" is one of a document.
 */
interface Index {
  /** The documents in the bundle's order, each with its first place and its number of sections. */
  documents: { documentId: string; first: number; sections: number; title: number; file: number }[];
  /** The files, each with its first section and the documents that use it. */
  files: { first: number; users: number[] }[];
  /** For each section, its file and the number of its outermost heading. */
  fileOf: number[];
  outerOf: number[];
  /** For each place, its document and its number of tokens. */
  documentAt: Int32Array;
  lengths: Int32Array;
  length: number;
  /** Of sections, save for `titles`, of documents. */
  text: Postings;
  outer: Postings;
  titles: Postings;
}

/**
 * Token to pairs of a number and a count. One pair with a count of 1 is kept as its number alone:
 * most tokens of a text full of distinct words are such, and an array each would double the memory.
 */
type Postings = Map<string, number | number[]>;

const indexes = new WeakMap<Bundle, Index>();

function post(into: Postings, at: number, tokens: string[]): void {
  const counts = new Map<string, number>();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  for (const [token, count] of counts) {
    const held = into.get(token);
    if (held === undefined) into.set(token, count === 1 ? at : [at, count]);
    else if (typeof held === 'number') into.set(token, [held, 1, at, count]);
    else held.push(at, count);
  }
}

/** Builds the index of a bundle, once. A host calls it when it loads a snapshot. */
export function indexBundle(bundle: Bundle): Index {
  const known = indexes.get(bundle);
  if (known) return known;
  const documents: Index['documents'] = [];
  const files: Index['files'] = [];
  const fileOf: number[] = [];
  const outerOf: number[] = [];
  const text: Index['text'] = new Map();
  const outer: Index['outer'] = new Map();
  const titles: Index['titles'] = new Map();
  // Outermost headings and titles are numbered, so that comparing two costs nothing.
  const names = new Map<string, number>();
  const numberOf = (name: string) => {
    const found = names.get(name) ?? names.size;
    names.set(name, found);
    return found;
  };
  const fileNumbers = new Map<readonly Section[], number>();
  /** For each section, the tokens of its outermost heading and of the rest. */
  const sizes: [outer: number, rest: number][] = [];
  const places: number[] = [];
  let length = 0;

  for (const document of bundle.documents.values()) {
    let file = fileNumbers.get(document.sections);
    if (file === undefined) {
      file = files.length;
      fileNumbers.set(document.sections, file);
      files.push({ first: sizes.length, users: [] });
      for (const { headingPath, text: written } of document.sections) {
        const [outermost = '', ...inner] = headingPath;
        const heading = tokenize(outermost);
        const rest = [...inner, written].flatMap(tokenize);
        post(outer, sizes.length, heading);
        post(text, sizes.length, rest);
        fileOf.push(file);
        outerOf.push(numberOf(outermost));
        sizes.push([heading.length, rest.length]);
      }
    }
    // Every section holds the title. It is read once, however many sections there are.
    const title = tokenize(document.title);
    post(titles, documents.length, title);
    const number = numberOf(document.title);
    const { first, users } = files[file]!;
    users.push(documents.length);
    documents.push({
      documentId: document.documentId,
      first: places.length,
      sections: document.sections.length,
      title: number,
      file,
    });
    for (let section = 0; section < document.sections.length; section++) {
      const [heading, rest] = sizes[first + section]!;
      // The outermost heading is often the title again, and then it does not count twice.
      const tokens = title.length + rest + (outerOf[first + section] === number ? 0 : heading);
      places.push(tokens);
      length += tokens;
    }
  }

  const documentAt = new Int32Array(places.length);
  documents.forEach(({ first, sections }, document) => {
    documentAt.fill(document, first, first + sections);
  });
  const lengths = Int32Array.from(places);
  const index = { documents, files, fileOf, outerOf, documentAt, lengths, length, text, outer, titles };
  indexes.set(bundle, index);
  return index;
}

function pairs(postings: Postings, token: string): number[] {
  const held = postings.get(token) ?? [];
  return typeof held === 'number' ? [held, 1] : held;
}

/** Calls `add` for the places that hold a token, more than once for a place that holds it twice over. */
function holding(index: Index, token: string, add: (place: number, count: number) => void): void {
  const { documents, files, fileOf, outerOf } = index;
  const titled = pairs(index.titles, token);
  for (let at = 0; at < titled.length; at += 2) {
    const { first, sections } = documents[titled[at]!]!;
    for (let place = first; place < first + sections; place++) add(place, titled[at + 1]!);
  }
  for (const [postings, outermost] of [
    [pairs(index.text, token), false],
    [pairs(index.outer, token), true],
  ] as const) {
    for (let at = 0; at < postings.length; at += 2) {
      const section = postings[at]!;
      const { first, users } = files[fileOf[section]!]!;
      for (const user of users) {
        const document = documents[user]!;
        if (outermost && document.title === outerOf[section]) continue;
        add(document.first + section - first, postings[at + 1]!);
      }
    }
  }
}

const k1 = 1.2;
const b = 0.75;
// UTF-16 code unit order, never a language's.
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export const bm25Search: Search = (bundles, query) => {
  // Places are numbered across the bundles by `sourceId`, then `documentId`, then position, which
  // is the order of equal scores.
  let total = 0;
  const searched = [...bundles]
    .sort((left, right) => compare(left.sourceId, right.sourceId))
    .map((bundle) => {
      const index = indexBundle(bundle);
      const offset = total;
      total += index.lengths.length;
      return { sourceId: bundle.sourceId, index, offset };
    });
  const lengths = new Int32Array(total);
  for (const { index, offset } of searched) lengths.set(index.lengths, offset);
  const average = searched.reduce((sum, { index }) => sum + index.length, 0) / total;
  const scores = new Float64Array(total);
  // The counts of one token, and the places that have one.
  const counts = new Int32Array(total);
  const touched = new Int32Array(total);

  for (const token of queryTokens(query)) {
    let found = 0;
    for (const { index, offset } of searched) {
      holding(index, token, (place, count) => {
        const at = offset + place;
        if (!counts[at]) touched[found++] = at;
        counts[at]! += count;
      });
    }
    const idf = Math.log(1 + (total - found + 0.5) / (found + 0.5));
    for (let next = 0; next < found; next++) {
      const at = touched[next]!;
      const count = counts[at]!;
      const norm = 1 - b + (b * lengths[at]!) / average;
      scores[at]! += (idf * count * (k1 + 1)) / (count + k1 * norm);
      counts[at] = 0;
    }
  }

  const hits: number[] = [];
  for (let at = 0; at < total; at++) {
    if (!scores[at]) continue;
    scores[at] = Math.round(scores[at]! * 1e6);
    hits.push(at);
  }
  return hits
    .sort((left, right) => scores[right]! - scores[left]! || left - right)
    .map((at) => {
      const { sourceId, index, offset } = searched.findLast((source) => source.offset <= at)!;
      const { documentId, first } = index.documents[index.documentAt[at - offset]!]!;
      return { sourceId, documentId, section: at - offset - first };
    });
};

const excerptLength = 240;
const lead = 80;
// How far into a section its excerpt looks for a word, so that a page of hits stays quick.
const scanned = 65_536;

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

/**
 * Makes excerpts for a query: at most 240 code points of a text, on one line, around the first word
 * of the query that starts in its first 65,536.
 */
export function excerpter(query: string): (text: string) => { excerpt: string; truncated: boolean } {
  const wanted = new Set(queryTokens(query));
  // A text repeats its words, and reading one as a token is most of the cost.
  const known = new Map<string, boolean>();
  const holds = (word: string) => {
    const found = known.get(word) ?? tokenize(word).some((token) => wanted.has(token));
    known.set(word, found);
    return found;
  };
  return (text) => {
    const reach = forward(text, 0, scanned);
    let start = 0;
    // Past the reach by the longest word, so that the last one is not cut.
    for (const match of text.slice(0, forward(text, reach, longestToken)).matchAll(writtenPattern)) {
      if (match.index >= reach) break;
      if (holds(match[0])) {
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
  };
}

export const excerpt = (text: string, query: string) => excerpter(query)(text);
