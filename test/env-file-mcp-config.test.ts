import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-env-file-'));
const fileDataDir = path.join(tmpDir, 'from-file');
const writeSetting = (name: string, value: string) => {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, `${value}\n`);
  return file;
};

delete process.env.DATA_DIR;
delete process.env.PUBLIC_URL;
process.env.DATA_DIR_FILE = writeSetting('data-dir', fileDataDir);
process.env.PUBLIC_URL_FILE = writeSetting('public-url', 'https://rsch.example/');
process.env.AF_OAUTH_AUTHORIZATION_SERVER = 'https://auth.example';
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SEED_DEFAULTS = 'false';

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('bootstrap config path honours DATA_DIR_FILE', async () => {
  const { getBootstrapConfigPath } = await import('../src/lib/config/bootstrap');
  assert.equal(
    getBootstrapConfigPath(),
    path.join(fileDataDir, 'data', 'bootstrap.json'),
  );
});

test('config.json path honours DATA_DIR_FILE', async () => {
  const { default: configManager } = await import('../src/lib/config');
  assert.equal(
    configManager.configPath,
    path.join(fileDataDir, 'data', 'config.json'),
  );
});

test('MCP 401 challenge uses PUBLIC_URL_FILE', async () => {
  const { POST } = await import('../src/app/api/mcp/route');
  const res = await POST(
    new Request('http://localhost/api/mcp', { method: 'POST', body: '{}' }),
  );
  assert.equal(res.status, 401);
  assert.match(
    res.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/rsch\.example\/\.well-known\/oauth-protected-resource\/api\/mcp"/,
  );
});
