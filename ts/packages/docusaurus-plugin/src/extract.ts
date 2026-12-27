// Reads one built HTML page: what decides whether it is included, and its content as sections.
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

export type Link = { text: string; url: string };
export type CodeBlock = { language: string | null; code: string };
export type Section = {
  anchor: string | null;
  headingPath: string[];
  level: number;
  text: string;
  links: Link[];
  codeBlocks: CodeBlock[];
};

export type Page = {
  canonical: string | undefined;
  noindex: boolean;
  /** The first heading of the page, if it has one. */
  heading: string | undefined;
  /** Whether the content holds something only a browser can show. */
  partial: boolean;
  /** `undefined` when no content element was found. Links are resolved against `canonical`. */
  sections(title: string): Section[] | undefined;
};

// The same URL forms the content-document schema accepts.
const linkUrl = /^(https?:\/\/[^\x00-\x20\x7f/?#\\]+([/?#][^\x00-\x20\x7f]*)?|mailto:[^\x00-\x20\x7f]+)$/;
const skipped = new Set(['script', 'style', 'template', 'noscript', 'svg', 'button', 'nav', 'iframe', 'canvas']);
const blocks = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'details', 'dialog', 'div', 'dl', 'dt',
  'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main',
  'ol', 'p', 'section', 'summary', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul',
]);

const isElement = (node: Node): node is Element => 'tagName' in node;
const children = (node: Node): Node[] => ('childNodes' in node ? node.childNodes : []);
const attribute = (element: Element, name: string) =>
  element.attrs.find((item) => item.name === name)?.value;
const classes = (element: Element) => (attribute(element, 'class') ?? '').split(/\s+/);
// Headings' anchor links, and the second of the two images a themed image renders.
const hidden = (element: Element) =>
  skipped.has(element.tagName) ||
  classes(element).some((name) => name === 'hash-link' || name.startsWith('themedComponent--dark'));
const headingLevel = (element: Element) =>
  /^h[1-6]$/.test(element.tagName) ? Number(element.tagName[1]) : undefined;
// ASCII whitespace only: a non-breaking space is content.
const collapse = (text: string) => text.replace(/[\t\n\f\r ]+/g, ' ');
const trim = (text: string) => text.replace(/^ | $/g, '');

function find(node: Node, matches: (element: Element) => boolean): Element | undefined {
  if (isElement(node) && matches(node)) return node;
  for (const child of children(node)) {
    const found = find(child, matches);
    if (found) return found;
  }
  return undefined;
}

// KaTeX renders a formula twice, to draw and to read aloud. Its TeX source stands for both.
const formula = (element: Element) =>
  classes(element).includes('katex') ? find(element, (item) => item.tagName === 'annotation') : undefined;

// A heading or a link's text longer than the format allows is cut, never inside a character.
const clip = (text: string) => (text.length > 512 ? [...text].slice(0, 512).join('') : text);

// The text of a subtree as one line, for headings and link labels.
function label(node: Node): string {
  const read = (item: Node): string => {
    if (item.nodeName === '#text') return (item as DefaultTreeAdapterTypes.TextNode).value;
    if (isElement(item)) {
      if (hidden(item)) return '';
      if (item.tagName === 'img') return attribute(item, 'alt') ?? '';
      if (item.tagName === 'br') return ' ';
      const tex = formula(item);
      if (tex) return read(tex);
    }
    return children(item).map(read).join('');
  };
  return trim(collapse(read(node)));
}

// The text of a `pre`, exactly. Highlighted code ends each line with `br`.
function source(node: Node): string {
  if (node.nodeName === '#text') return (node as DefaultTreeAdapterTypes.TextNode).value;
  if (isElement(node)) {
    if (hidden(node)) return '';
    if (node.tagName === 'br') return '\n';
  }
  return children(node).map(source).join('');
}

function count(node: Node, role: string): number {
  const own = isElement(node) && attribute(node, 'role') === role ? 1 : 0;
  return children(node).reduce((sum, child) => sum + count(child, role), own);
}

function language(element: Element): string | null {
  const marked = find(element, (item) => classes(item).some((name) => name.startsWith('language-')));
  const name = marked && classes(marked).find((item) => item.startsWith('language-'))!.slice('language-'.length);
  return !name || name === 'text' ? null : name;
}

/** Text being written, with whitespace and line breaks held back until more text follows. */
class Writer {
  value = '';
  #space = false;
  #line = false;

  add(text: string): void {
    const collapsed = collapse(text);
    const word = trim(collapsed);
    if (collapsed.startsWith(' ')) this.#space = true;
    if (!word) return;
    this.raw(word);
    this.#space = collapsed.endsWith(' ');
  }

  raw(text: string): void {
    if (this.value) this.value += this.#line ? '\n' : this.#space ? ' ' : '';
    this.value += text;
    this.#space = false;
    this.#line = false;
  }

  break(): void {
    this.#line = true;
  }
}

type Open = { section: Section; writer: Writer };

const open = (anchor: string | null, path: string[], level: number): Open => ({
  section: { anchor, headingPath: path, level, text: '', links: [], codeBlocks: [] },
  writer: new Writer(),
});

function sectionsOf(root: Element, title: string, base: string): Section[] {
  const done: Open[] = [];
  let current = open(null, [title], 1);
  let headings = [{ level: 1, text: title }];
  let first = true;
  const anchors = new Set<string>();

  const addLink = (element: Element) => {
    const href = attribute(element, 'href');
    if (href === undefined || !URL.canParse(href, base)) return;
    const url = new URL(href, base).href;
    // A longer address than the format allows is left out: cut, it would lead elsewhere.
    if (url.length <= 2048 && linkUrl.test(url)) {
      current.section.links.push({ text: clip(label(element)), url });
    }
  };

  // Starts a section at a heading. Returns false for a heading that stays part of the current one.
  const heading = (element: Element, level: number): boolean => {
    const text = clip(label(element));
    const id = attribute(element, 'id') || null;
    const anchor = id !== null && [...id].length > 512 ? null : id;
    // The page's own heading names the section its introduction is in.
    const own = first && level === 1 && !current.writer.value && !current.section.links.length;
    if (!text || (!own && (anchor === null || anchors.has(anchor)))) return false;
    first = false;
    if (anchor !== null) anchors.add(anchor);
    if (own) {
      headings = [{ level, text }];
      current = open(anchor, [text], level);
    } else {
      done.push(current);
      headings = [...headings.filter((item) => item.level < level), { level, text }];
      current = open(anchor, headings.map((item) => item.text), level);
    }
    const links = (node: Node) => {
      if (isElement(node)) {
        if (hidden(node)) return;
        if (node.tagName === 'a') addLink(node);
      }
      children(node).forEach(links);
    };
    links(element);
    return true;
  };

  const walk = (node: Node): void => {
    if (node.nodeName === '#text') {
      current.writer.add((node as DefaultTreeAdapterTypes.TextNode).value);
      return;
    }
    if (!isElement(node)) {
      children(node).forEach(walk);
      return;
    }
    if (hidden(node)) return;
    const tex = formula(node);
    if (tex) {
      current.writer.add(label(tex));
      return;
    }
    const level = headingLevel(node);
    if (level !== undefined && heading(node, level)) return;
    const tag = node.tagName;
    if (tag === 'img') current.writer.add(attribute(node, 'alt') ?? '');
    else if (tag === 'br') current.writer.break();
    else if (tag === 'pre') {
      const code = source(node).replace(/\r\n?/g, '\n').replace(/\n$/, '');
      current.writer.break();
      if (code) current.writer.raw(code);
      current.writer.break();
      current.section.codeBlocks.push({ language: language(node), code });
    } else {
      if (tag === 'a') addLink(node);
      const block = blocks.has(tag);
      if (block) current.writer.break();
      let cells = 0;
      for (const child of children(node)) {
        if (tag === 'tr' && isElement(child) && (child.tagName === 'td' || child.tagName === 'th')) {
          if (cells++ > 0) current.writer.add(' | ');
        }
        walk(child);
      }
      if (block) current.writer.break();
    }
  };

  // A code block carries its language on the elements around `pre`, so mark `pre` with it first.
  const mark = (node: Node, inherited: string | undefined): void => {
    if (isElement(node)) {
      const name = classes(node).find((item) => item.startsWith('language-'));
      inherited = name ?? inherited;
      if (node.tagName === 'pre' && !name && inherited) node.attrs.push({ name: 'class', value: inherited });
    }
    for (const child of children(node)) mark(child, inherited);
  };

  mark(root, undefined);
  walk(root);
  done.push(current);
  return done.map(({ section, writer }) => ({ ...section, text: writer.value }));
}

export type Kind = 'docs' | 'blog' | 'pages';

// Each kind of page has one element that holds its content and none of the theme's own text.
function contentOf(document: Node, kind: Kind): Element | undefined {
  if (kind === 'docs') return find(document, (element) => classes(element).includes('theme-doc-markdown'));
  if (kind === 'blog') return find(document, (element) => attribute(element, 'id') === '__blog-post-container');
  const main = find(document, (element) => element.tagName === 'main');
  const mdx = find(document, (element) => element.tagName === 'html' && classes(element).includes('mdx-page'));
  // Beside an MDX page's article are its contents list and edit details.
  return mdx && main ? find(main, (element) => element.tagName === 'article') : main;
}

export function readPage(html: string, kind: Kind): Page {
  const document = parse(html);
  const robots = (element: Element) =>
    element.tagName === 'meta' &&
    attribute(element, 'name')?.toLowerCase() === 'robots' &&
    /\b(noindex|none)\b/i.test(attribute(element, 'content') ?? '');
  const canonical = find(
    document,
    (element) => element.tagName === 'link' && attribute(element, 'rel') === 'canonical',
  );
  const main = find(document, (element) => element.tagName === 'main');
  const root = contentOf(document, kind);
  const h1 = (element: Element) => element.tagName === 'h1';
  // A blog post's `h1` is beside its content, not inside it.
  const title = (root && find(root, h1)) ?? find(main ?? document, h1);
  const heading = (title && label(title)) || undefined;
  const href = canonical && attribute(canonical, 'href');
  return {
    canonical: href,
    noindex: find(document, robots) !== undefined,
    heading,
    partial:
      root !== undefined &&
      (find(
        root,
        (element) =>
          element.tagName === 'iframe' ||
          element.tagName === 'canvas' ||
          attribute(element, 'data-mcp-partial') !== undefined,
      ) !== undefined ||
        // A lazy tab is in the list, but only the selected one has its panel built.
        count(root, 'tab') > count(root, 'tabpanel')),
    sections: (title) => root && sectionsOf(root, title, href ?? 'invalid:'),
  };
}
