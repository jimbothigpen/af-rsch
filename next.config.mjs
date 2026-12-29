import { getEnvOrFile } from '@agent-fabric/core/config';
import { buildSecurityHeaders } from '@agent-fabric/core/ops';
import pkg from './package.json' with { type: 'json' };

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  images: {
    remotePatterns: [],
  },
  serverExternalPackages: [
    'pdf-parse',
    'playwright',
    'officeparser',
    'file-type',
  ],
  outputFileTracingIncludes: {
    '/api/**': [
      './node_modules/@napi-rs/canvas/**',
      './node_modules/@napi-rs/canvas-linux-x64-gnu/**',
      './node_modules/@napi-rs/canvas-linux-x64-musl/**',
    ],
  },
  env: {
    BUILD_VERSION: getEnvOrFile('BUILD_VERSION') || pkg.version,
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
  async headers() {
    const securityHeaders = buildSecurityHeaders({
      hsts: process.env.NODE_ENV === 'production',
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    });
    return [
      {
        source: '/:path*',
        headers: Object.entries(securityHeaders).map(([key, value]) => ({ key, value })),
      },
    ];
  },
};

export default nextConfig;
