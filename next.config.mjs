import { serviceNextConfig } from '@agent-fabric/core/next/config';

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
