import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPage } from './extract.ts';

const page = (content: string, head = '') =>
  readPage(
    `<!doctype html><html><head><link rel="canonical" href="https://example.test/a/b">${head}</head>` +
      `<body><main><article><div class="theme-doc-markdown markdown">${content}</div></article></main></body></html>`,
    'docs',
  );
const sections = (content: string) => page(content).sections('Fallback')!;

test('a heading without a new anchor stays in the section before it', () => {
  const found = sections(
    '<h1>Title</h1><h2 id="a">A</h2><p>one</p><h2>No id</h2><p>two</p><h2 id="a">Again</h2><h2 id="e"></h2>',
  );
  assert.deepEqual(found.map((s) => [s.anchor, s.text]), [
    [null, ''],
    ['a', 'one\nNo id\ntwo\nAgain'],
  ]);
});

test('text before the first heading takes the fallback title', () => {
  assert.deepEqual(sections('<p>before</p><h3 id="x">X</h3>').map((s) => [s.headingPath, s.level, s.text]), [
    [['Fallback'], 1, 'before'],
    [['Fallback', 'X'], 3, ''],
  ]);
});

test('only web and mail links are kept', () => {
  const [section] = sections(
    '<p><a href="javascript:alert(1)">a</a> <a href="data:text/plain,b">b</a> <a href="c">c</a> <a href="#d"><img alt="d"></a></p>',
  );
  assert.deepEqual(section!.links, [
    { text: 'c', url: 'https://example.test/a/c' },
    { text: 'd', url: 'https://example.test/a/b#d' },
  ]);
  assert.equal(section!.text, 'a b c d');
});

test('scripts, styles, controls and comments are not content', () => {
  const [section] = sections(
    '<p>kept<script>gone</script><style>gone</style><button>gone</button><!-- gone --><template>gone</template></p>',
  );
  assert.equal(section!.text, 'kept');
});

test('a robots meta tag and browser-only elements are noticed', () => {
  assert.equal(page('', '<meta name="Robots" content="nofollow, NOINDEX">').noindex, true);
  assert.equal(page('', '<meta name="robots" content="nofollow">').noindex, false);
  assert.equal(page('<iframe src="x"></iframe>').partial, true);
  assert.equal(page('<div data-mcp-partial></div>').partial, true);
  assert.equal(page('<p>x</p>').partial, false);
});

test('a page with no content element has no sections', () => {
  assert.equal(readPage('<html><body><div>x</div></body></html>', 'pages').sections('T'), undefined);
  // A docs page without the theme's content element is not guessed at.
  assert.equal(readPage('<html><body><main><p>x</p></main></body></html>', 'docs').sections('T'), undefined);
});

test('an MDX page is its article, without the contents list and edit details beside it', () => {
  const mdx = readPage(
    '<html class="mdx-wrapper mdx-page"><body><main><article><h1>About</h1><h2 id="one">One</h2><p>Body.</p></article>' +
      '<a href="https://example.test/edit">Edit this page</a><ul><li>One</li></ul></main></body></html>',
    'pages',
  );
  assert.deepEqual(mdx.sections('About')!.map((s) => [s.text, s.links]), [['', []], ['Body.', []]]);
});

test('another standalone page is the whole of its main element', () => {
  const custom = readPage(
    '<html><body><main><article><div class="markdown">One</div></article>' +
      '<article><div class="markdown">Two</div></article><p>Three</p></main></body></html>',
    'pages',
  );
  assert.equal(custom.sections('T')![0]!.text, 'One\nTwo\nThree');
});

test('a later h1 does not rename the sections before it', () => {
  const found = sections('<p>intro</p><h2 id="a">A</h2><h1>Appendix</h1>');
  assert.deepEqual(found.map((s) => s.headingPath), [['Fallback'], ['Fallback', 'A']]);
});

test('a formula is its TeX source, once', () => {
  const [section] = sections(
    '<p>Area <span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>x</mi></mrow>' +
      '<annotation encoding="application/x-tex">x^2</annotation></semantics></math></span>' +
      '<span class="katex-html" aria-hidden="true">x2</span></span></p>',
  );
  assert.equal(section!.text, 'Area x^2');
});

test('a tab without its panel marks the page partial', () => {
  const tabs = (panels: string) => page(`<ul role="tablist"><li role="tab">a</li><li role="tab">b</li></ul>${panels}`);
  assert.equal(tabs('<div role="tabpanel">A</div>').partial, true);
  assert.equal(tabs('<div role="tabpanel">A</div><div role="tabpanel" hidden>B</div>').partial, false);
});

test('what is longer than the format allows is cut or left out', () => {
  const long = 'é'.repeat(600);
  const found = sections(
    `<h1>T</h1><p><a href="/${'a'.repeat(2048)}">gone</a> <a href="/b">${long}</a></p>` +
      `<h2 id="${'a'.repeat(513)}">No anchor</h2><h2 id="x">${long}</h2>`,
  );
  assert.deepEqual(found.map((s) => s.anchor), [null, 'x']);
  assert.deepEqual(found[0]!.links, [{ text: 'é'.repeat(512), url: 'https://example.test/b' }]);
  assert.equal(found[1]!.headingPath.at(-1), 'é'.repeat(512));
});
