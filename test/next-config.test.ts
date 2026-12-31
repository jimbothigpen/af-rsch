import assert from 'node:assert/strict';
import { afterEach, test, vi } from 'vitest';
import { serviceNextConfig } from '@agent-fabric/core/next/config';

vi.mock('@agent-fabric/core/next/config', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@agent-fabric/core/next/config')>();
  return { serviceNextConfig: vi.fn(actual.serviceNextConfig) };
});

const factory = vi.mocked(serviceNextConfig);

async function loadConfig() {
  vi.resetModules();
  factory.mockClear();
  const { default: config } = await import('../next.config.mjs');
  return config;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

test('af0a3ae0: next.config.mjs is what core serviceNextConfig returns', async () => {
  const config = await loadConfig();
  assert.equal(factory.mock.calls.length, 1);
  assert.equal(config, factory.mock.results[0]?.value);
});

test('af0a3ae0: only service-specific options are passed to the factory', async () => {
  await loadConfig();
  const options = factory.mock.calls[0]?.[0] ?? {};
  assert.deepEqual(Object.keys(options).sort(), [
    'images',
    'overrides',
    'securityHeaders',
    'serverExternalPackages',
  ]);
  assert.deepEqual(Object.keys(options.securityHeaders ?? {}), ['imgSrc']);
  assert.deepEqual(Object.keys(options.overrides ?? {}).sort(), [
    'outputFileTracingIncludes',
    'rewrites',
    'turbopack',
    'webpack',
  ]);
});

test('af0a3ae0: parser packages, canvas tracing, images and turbopack root are kept', async () => {
  const config = await loadConfig();
  assert.equal(config.output, 'standalone');
  assert.equal(config.poweredByHeader, false);
  for (const name of ['pdf-parse', 'playwright', 'officeparser', 'file-type']) {
    assert.ok(config.serverExternalPackages?.includes(name), name);
  }
  assert.deepEqual(config.outputFileTracingIncludes, {
    '/api/**': [
      './node_modules/@napi-rs/canvas/**',
      './node_modules/@napi-rs/canvas-linux-x64-gnu/**',
      './node_modules/@napi-rs/canvas-linux-x64-musl/**',
    ],
  });
  assert.deepEqual(config.images, { remotePatterns: [] });
  assert.deepEqual(config.turbopack, { root: process.cwd() });
});

test('af0a3ae0: only the browser bundle drops zlib', async () => {
  const config = await loadConfig();
  const bundle = (isServer: boolean) =>
    config.webpack!({ resolve: { alias: { a: 'b' } } }, { isServer } as never);
  assert.deepEqual(bundle(false).resolve.alias, { a: 'b', zlib: false });
  assert.deepEqual(bundle(true).resolve.alias, { a: 'b' });
});

test('af0a3ae0: every path gets the security headers, with https images allowed', async () => {
  for (const [nodeEnv, hsts] of [
    ['production', 'max-age=31536000; includeSubDomains'],
    ['development', undefined],
  ] as const) {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv('PUBLIC_URL', '');
    const config = await loadConfig();
    const rules = await config.headers!();
    assert.equal(rules.length, 1);
    const [rule] = rules;
    assert.ok(rule);
    assert.equal(rule.source, '/:path*');
    const headers = Object.fromEntries(
      rule.headers.map(({ key, value }) => [key, value]),
    );
    assert.match(headers['Content-Security-Policy'] ?? '', /img-src 'self' data: blob: https:;/);
    assert.equal(headers['X-Frame-Options'], 'DENY');
    assert.equal(headers['Strict-Transport-Security'], hsts);
  }
});
