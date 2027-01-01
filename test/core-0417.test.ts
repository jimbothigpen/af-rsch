import { afterAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-core-0417-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  return { tmpDir };
});

import { safeFetch } from '@agent-fabric/core/net';
import { resolveVersion } from '@agent-fabric/core/ops';
import configManager from '../src/lib/config';
import { closeDbConnections } from '../src/lib/db/client';
import { buildAgentCard } from '../src/lib/a2a';

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

test('each page takes its title from core pageMetadata', async () => {
  const pages: [string, string][] = [
    ['../src/app/search/layout', 'Search'],
    ['../src/app/library/layout', 'Library'],
    ['../src/app/research/layout', 'Research'],
    ['../src/app/assistant/layout', 'Assistant'],
    ['../src/app/settings/page', 'Settings'],
    ['../src/app/login/page', 'Sign In'],
    ['../src/app/assistant/page', 'Assistant'],
    ['../src/app/c/[chatId]/page', 'Chat'],
    ['../src/app/library/page', 'Library'],
    ['../src/app/research/page', 'Research'],
    ['../src/app/search/page', 'Search'],
    ['../src/app/share/page', 'Share'],
  ];
  for (const [file, title] of pages) {
    const mod = (await import(file)) as { metadata?: { title?: unknown } };
    assert.equal(mod.metadata?.title, title, file);
  }
  // The start page is `af-rsch`: the root layout's default.
  assert.doesNotMatch(read('src/app/page.tsx'), /\btitle:/);
  assert.doesNotMatch(read('src/app/layout.tsx'), /\btitle:/);
});

test('titles set in the browser come from core formatPageTitle', () => {
  for (const rel of ['src/components/Chat.tsx', 'src/lib/hooks/useChat.tsx']) {
    const source = read(rel);
    assert.match(source, /document\.title = formatPageTitle\(/, rel);
    assert.doesNotMatch(source, /- af-rsch/, rel);
  }
});

test('the service keeps no copy of the font, its version or its long title', () => {
  const fonts = path.join(REPO_ROOT, 'public/fonts');
  assert.deepEqual(fs.existsSync(fonts) ? fs.readdirSync(fonts) : [], []);
  assert.doesNotMatch(read('src/app/manifest.ts'), /name: ['"]|shortName/);
  assert.equal(buildAgentCard('http://localhost').version, resolveVersion().version);
});

test('saved outbound address settings govern calls that name no egress mode', async () => {
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const call = () =>
    safeFetch(`http://127.0.0.1:${port}/`, { allowedPorts: [port] });
  try {
    await configManager.hydrateFromDatabase();
    const settings = configManager.providerSettings!;
    assert.equal(await (await call()).text(), 'ok');

    await settings.set('outbound.allowPrivate', 'false');
    await assert.rejects(call, { code: 'blocked_address' });

    await settings.set('outbound.allowedHosts', '127.0.0.1');
    assert.equal(await (await call()).text(), 'ok');

    // Core's keys are not part of the app's own config.
    await configManager.hydrateFromDatabase(true);
    const keys = Object.keys(configManager.getCurrentConfig());
    assert.deepEqual(keys.filter((key) => key.includes('outbound')), []);
  } finally {
    server.close();
  }
});

test('after a failed first settings load an outgoing call is refused', async () => {
  // No settings were ever read, and reading them failed.
  const loaded = configManager.providerSettings;
  configManager.providerSettings = undefined;
  configManager.loadFailed = true;
  try {
    await assert.rejects(safeFetch('http://127.0.0.1:9/', { allowedPorts: [9] }), {
      code: 'settings_unavailable',
    });
  } finally {
    configManager.loadFailed = false;
    configManager.providerSettings = loaded;
  }
});

test('the settings page offers the address settings from core', () => {
  const source = read('src/components/Settings/RschSettings.tsx');
  assert.match(source, /outboundSettingsDefinition/);
  assert.match(source, /general:/);
});
