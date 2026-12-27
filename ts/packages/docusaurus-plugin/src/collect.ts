// Chooses the documents of a bundle from what the docs, blog and pages plugins loaded.

export type Candidate = {
  documentId: string;
  collection: 'docs' | 'blog' | 'pages';
  /** Missing for a listed standalone page, which takes its title from its heading. */
  title: string | undefined;
  permalink: string;
  tags: string[];
  /** The source file, as `@site/...`. */
  source: string | undefined;
};

type Entry = {
  id?: string;
  title?: string;
  permalink: string;
  tags?: { label: string }[];
  source?: string;
  draft?: boolean;
  unlisted?: boolean;
  frontMatter?: { draft?: boolean };
};

type Instances<T> = Record<string, T> | undefined;

/** The parts of Docusaurus's `allContent` that are read. */
export type AllContent = {
  'docusaurus-plugin-content-docs'?: Instances<{ loadedVersions: { isLast: boolean; docs: Entry[] }[] }>;
  'docusaurus-plugin-content-blog'?: Instances<{ blogPosts: { id: string; metadata: Entry }[] }>;
  'docusaurus-plugin-content-pages'?: Instances<Entry[] | null>;
};

const published = (entry: Entry) => !entry.draft && !entry.unlisted && !entry.frontMatter?.draft;
const tags = (entry: Entry) => [...new Set((entry.tags ?? []).map((tag) => tag.label).filter(Boolean))];
const instance = (name: string) => (name === 'default' ? '' : `${name}/`);
const slashes = /^\/+|\/+$/g;

export function collect(content: AllContent, include: string[], baseUrl: string): Candidate[] {
  const found: Candidate[] = [];
  const add = (collection: Candidate['collection'], id: string, entry: Entry) => {
    found.push({
      documentId: `${collection}/${id}`,
      collection,
      title: entry.title,
      permalink: entry.permalink,
      tags: tags(entry),
      source: entry.source,
    });
  };

  for (const [name, docs] of Object.entries(content['docusaurus-plugin-content-docs'] ?? {})) {
    // Only the version the site shows by default.
    for (const version of docs.loadedVersions.filter((item) => item.isLast)) {
      for (const doc of version.docs.filter(published)) add('docs', `${instance(name)}${doc.id}`, doc);
    }
  }
  for (const [name, blog] of Object.entries(content['docusaurus-plugin-content-blog'] ?? {})) {
    for (const post of blog.blogPosts.filter((item) => published(item.metadata))) {
      add('blog', `${instance(name)}${post.id.replace(slashes, '')}`, post.metadata);
    }
  }

  const pages = Object.values(content['docusaurus-plugin-content-pages'] ?? {}).flatMap((list) => list ?? []);
  for (const listed of include) {
    const route = listed.replace(slashes, '');
    const path = baseUrl + route;
    const page = pages.find((item) => item.permalink.replace(/\/$/, '') === path.replace(/\/$/, ''));
    if (!page) throw new Error(`included route "${listed}" is not a standalone page of this site`);
    if (published(page)) {
      add('pages', route || 'index', { permalink: page.permalink, ...(page.source && { source: page.source }) });
    }
  }
  return found;
}
