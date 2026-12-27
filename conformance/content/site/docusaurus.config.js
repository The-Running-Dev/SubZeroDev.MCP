// A synthetic site for the content plugin. Every FIXTURE- marker must stay out of the bundle.
export default {
  title: 'Fixture',
  url: 'https://example.test',
  baseUrl: '/product/',
  trailingSlash: false,
  onBrokenLinks: 'throw',
  i18n: { defaultLocale: 'en', locales: ['en', 'fr'] },
  presets: [
    [
      'classic',
      {
        docs: { routeBasePath: 'docs' },
        pages: {
          editUrl: 'https://example.test/FIXTURE-EDIT',
          showLastUpdateAuthor: true,
        },
        blog: { onUntruncatedBlogPosts: 'ignore', onInlineAuthors: 'ignore' },
        theme: {},
      },
    ],
  ],
  plugins: [
    [
      '@subzerodevelopment/docusaurus-plugin-mcp-content',
      { sourceId: 'fixture', include: ['about'], sourceRevision: '0123456789abcdef' },
    ],
  ],
};
