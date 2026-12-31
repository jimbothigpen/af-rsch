import fs from 'node:fs';
import path from 'node:path';
import {
  getRedirectUrl,
  getRewrittenUrl,
  unstable_getResponseFromNextConfig as respond,
} from 'next/experimental/testing/server';
import { expect, test } from 'vitest';
import nextConfig from '../next.config.mjs';

const root = path.resolve(__dirname, '..');
const api = path.join(root, 'src/app/api');
const origin = 'http://localhost:3000';

/** Published path, its replacement, and the replacement's route directory. */
const ALIASES: [string, string, string][] = [
  ['rag/collections', 'collections', 'collections'],
  ['rag/collections/c1', 'collections/c1', 'collections/[id]'],
  ['rag/documents', 'documents', 'documents'],
  ['rag/documents/d1', 'documents/d1', 'documents/[id]'],
  ['rag/documents/d1/recrawl', 'documents/d1/recrawls', 'documents/[id]/recrawls'],
  ['rag/crawl', 'crawls', 'crawls'],
  ['rag/search', 'document-searches', 'document-searches'],
  ['chat', 'chat-messages', 'chat-messages'],
  ['search', 'searches', 'searches'],
  ['web-search', 'web-searches', 'web-searches'],
  ['stt', 'transcriptions', 'transcriptions'],
  ['reconnect/s1', 'streams/s1/connections', 'streams/[id]/connections'],
  ['admin/scraping', 'scraping-settings', 'scraping-settings'],
  ['admin/scraping/test', 'scraping-settings/test', 'scraping-settings/test'],
];

const route = (url: string) => respond({ url, nextConfig });

test.each(ALIASES)('/api/%s is rewritten to /api/%s', async (legacy, current) => {
  const response = await route(`${origin}/api/${legacy}?q=a&limit=2`);
  expect(getRewrittenUrl(response)).toBe(`${origin}/api/${current}?q=a&limit=2`);
  expect(getRedirectUrl(response)).toBeNull();
});

test('the aliases run before the file system, so no route can shadow one', async () => {
  const rewrites = await nextConfig.rewrites?.();
  expect(rewrites).toMatchObject({ beforeFiles: expect.any(Array) });
  expect((rewrites as { beforeFiles: unknown[] }).beforeFiles).toHaveLength(ALIASES.length);
});

test('each operation has one route file, at its new path', () => {
  const has = (dir: string) => fs.existsSync(path.join(api, dir, 'route.ts'));
  expect(ALIASES.filter(([, , dir]) => !has(dir))).toEqual([]);
  const legacyDirs = ['rag', 'chat', 'search', 'web-search', 'stt', 'reconnect', 'admin/scraping'];
  expect(legacyDirs.filter((dir) => fs.existsSync(path.join(api, dir)))).toEqual([]);
});

test('new paths and outside protocols are not rewritten', async () => {
  const untouched = [
    ...ALIASES.map(([, current]) => current),
    'chats',
    'chats/c1',
    'assistant/chat',
    'v1/chat/completions',
    'v1/models',
    'ag-ui',
    'ag-ui/quality',
  ];
  for (const url of untouched) {
    const response = await route(`${origin}/api/${url}`);
    expect([url, getRewrittenUrl(response)]).toEqual([url, null]);
  }
});

function sources(dir: string, extension: RegExp): string[] {
  return fs
    .readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => extension.test(file) && !file.includes('build/'))
    .map((file) => path.join(dir, file));
}

test('nothing in the repository calls a legacy path', () => {
  const legacy =
    /\/api\/(rag\b|chat(?![a-z-])|search(?![a-z-])|web-search(?![a-z-])|stt\b|reconnect\b|admin\/scraping\b)/;
  const files = [
    ...sources('src', /\.tsx?$/),
    ...sources('android/app/src', /\.kt$/),
    ...sources('docs/API', /\.md$/),
    'android/README.md',
    'README.md',
  ];
  const found = files.flatMap((file) =>
    fs
      .readFileSync(path.join(root, file), 'utf8')
      .split('\n')
      .flatMap((line, index) => (legacy.test(line) ? [`${file}:${index + 1}`] : [])),
  );
  expect(found).toEqual([]);
});

test('every literal API address the web client fetches has a route', () => {
  const routes = sources('src/app/api', /route\.ts$/)
    .filter((file) => !file.includes('[...notFound]'))
    .map((file) => path.dirname(file).slice('src/app'.length))
    .map((dir) => new RegExp(`^${dir.replace(/\[[^\]]+\]/g, '[^/]+')}$`));
  const unknown = sources('src', /\.tsx$/).flatMap((file) =>
    [...fs.readFileSync(path.join(root, file), 'utf8').matchAll(/fetch\(\s*[`'"](\/api\/[^`'"]*)/g)]
      // A trailing `${qs}` is a query string; any other `${...}` is one segment.
      .map((match) => match[1]!.replace(/\$\{qs\}$/, '').replace(/\$\{[^}]+\}/g, 'x').split('?')[0]!)
      .filter((url) => !routes.some((pattern) => pattern.test(url)))
      .map((url) => `${file}: ${url}`),
  );
  expect(unknown).toEqual([]);
});

test('the Android README explains a signed build from OpenBao without CI or key material', () => {
  const readme = fs.readFileSync(path.join(root, 'android/README.md'), 'utf8');
  for (const name of [
    'OpenBao',
    'svc/af-rsch/android-signing',
    'AF_RSCH_KEYSTORE_PATH',
    'AF_RSCH_KEYSTORE_PASSWORD',
    'AF_RSCH_KEY_ALIAS',
    'AF_RSCH_KEY_PASSWORD',
    'No CI',
  ]) {
    expect(readme).toContain(name);
  }
  expect(readme).not.toMatch(/BEGIN [A-Z ]*KEY|myfacetwittertube|hvs\.[A-Za-z0-9]/);
});
