import { serviceNextConfig } from '@agent-fabric/core/next/config';

// Published paths that installed clients still call. Each is served by the
// handler at its new path: a rewrite, never a redirect. Remove one only when
// the logs show that nothing uses it.
const legacyPaths = [
  ['rag/collections', 'collections'],
  ['rag/collections/:id', 'collections/:id'],
  ['rag/documents', 'documents'],
  ['rag/documents/:id', 'documents/:id'],
  ['rag/documents/:id/recrawl', 'documents/:id/recrawls'],
  ['rag/crawl', 'crawls'],
  ['rag/search', 'document-searches'],
  ['chat', 'chat-messages'],
  ['search', 'searches'],
  ['web-search', 'web-searches'],
  ['stt', 'transcriptions'],
  ['reconnect/:id', 'streams/:id/connections'],
  ['admin/scraping', 'scraping-settings'],
  ['admin/scraping/test', 'scraping-settings/test'],
];

export default serviceNextConfig({
  serverExternalPackages: [
    'pdf-parse',
    'playwright',
    'officeparser',
    'file-type',
  ],
  images: {
    remotePatterns: [],
  },
  securityHeaders: {
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
  },
  overrides: {
    async rewrites() {
      return {
        beforeFiles: legacyPaths.map(([from, to]) => ({
          source: `/api/${from}`,
          destination: `/api/${to}`,
        })),
      };
    },
    outputFileTracingIncludes: {
      '/api/**': [
        './node_modules/@napi-rs/canvas/**',
        './node_modules/@napi-rs/canvas-linux-x64-gnu/**',
        './node_modules/@napi-rs/canvas-linux-x64-musl/**',
      ],
    },
    webpack(config, { isServer }) {
      // ChartBlock takes a nav icon from `@agent-fabric/core/icons`, whose PNG
      // builder imports zlib. The browser never calls it: leave out the polyfill.
      if (!isServer) config.resolve.alias = { ...config.resolve.alias, zlib: false };
      return config;
    },
    turbopack: {
      root: process.cwd(),
    },
  },
});
