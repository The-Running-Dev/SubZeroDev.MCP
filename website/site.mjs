// One entry per site. Every statement comes from the named repository's source on 2026-12-30.
const gh = (r) => `https://github.com/The-Running-Dev/SubZeroDev.${r}`;

export const site = { name: "mcp", title: "MCP", projects: "MCP", group: "Developer Tools",
  card: "One tool contract, content format and servers for MCP.",
  headline: "One Contract for Every MCP Server",
  source: gh("MCP"), licence: "MIT",
  intro: "A shared MCP tool contract, content bundle format and server packages for SubZeroDev products, in TypeScript and .NET.",
  picture: (h) => h.flow(["A Docusaurus site", "Content bundle", "Content host", "Your MCP client"], "How a documentation site reaches an agent"),
  overview: (h) => h.table([["Contract", "JSON Schemas, rules and test vectors that every implementation follows. Version 1.0 is not final."], ["TypeScript", "Contracts, server, content, client and Docusaurus plugin packages, and a content host."], [".NET", "Contracts, server, content and client packages. There is no .NET content host yet."], ["Published", "Two npm packages at 0.1.0: the contracts and the Docusaurus plugin. Nothing else is published, and nothing is deployed."]]),
  docs: (h) => h.head("Publish a Docusaurus Site as a Content Bundle") + h.p("Needs Docusaurus 3.10 or later and Node 22 or later.") + h.code("npm install @subzerodevelopment/docusaurus-plugin-mcp-content") + h.code("plugins: [['@subzerodevelopment/docusaurus-plugin-mcp-content', { sourceId: 'docs' }]],")
    + h.head("Serve It") + h.p("From a checkout of the repository:") + h.code("npm ci\nnpm run build\nnode hosts/content-host/dist/main.js --config host.json") + h.p("Without --listen the MCP client starts it and talks over stdin and stdout. With --listen 127.0.0.1:3000 it serves HTTP at /mcp.")
    + h.head("The Five Content Tools") + h.table([["content_sources", "The sources you may see and how old each one is"], ["content_list", "Document summaries, filtered by source, collection and tag"], ["content_search", "Ranked sections with an excerpt"], ["content_sections", "The outline of one document"], ["content_get", "The text and links of one document, or of named sections"]]) };
