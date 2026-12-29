import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, test } from 'vitest';

const tmpDir = fs.mkdtempSync(
  path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-env-logout-android-'),
);
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.AUTH_MODE = 'open-dev';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SEED_DEFAULTS = 'false';

const REPO_ROOT = path.resolve(__dirname, '..');

const savedEnv: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined) {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

afterEach(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
    delete savedEnv[key];
  }
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('logout and android download routes use getEnvOrFile instead of direct process.env reads', () => {
  const checks: Array<{ file: string; forbidden: RegExp }> = [
    { file: 'src/app/api/auth/logout/route.ts', forbidden: /process\.env\.PUBLIC_URL/ },
    { file: 'src/lib/auth/logout.ts', forbidden: /process\.env\.PUBLIC_URL/ },
    {
      file: 'src/app/api/downloads/android/route.ts',
      forbidden: /process\.env\.AF_RSCH_ANDROID_APK_(PATH|URL)/,
    },
  ];

  for (const { file, forbidden } of checks) {
    const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.equal(
      forbidden.test(src),
      false,
      `${file} should not read ${forbidden} directly; use getEnvOrFile`,
    );
  }
});

test('downloads/android honors AF_RSCH_ANDROID_APK_PATH_FILE via getEnvOrFile', async () => {
  const apkFile = path.join(tmpDir, 'test.apk');
  const apkBytes = Buffer.from('PK\x03\x04dummy-apk-content');
  fs.writeFileSync(apkFile, apkBytes);

  const apkPathSecretFile = path.join(tmpDir, 'apk_path_secret');
  fs.writeFileSync(apkPathSecretFile, `${apkFile}\n`, 'utf8');

  setEnv('AF_RSCH_ANDROID_APK_PATH', undefined);
  setEnv('AF_RSCH_ANDROID_APK_PATH_FILE', apkPathSecretFile);
  setEnv('AF_RSCH_ANDROID_APK_URL', 'none');

  const route = await import('../src/app/api/downloads/android/route');

  const headRes = await route.HEAD(
    new Request('http://localhost:3000/api/downloads/android', { method: 'HEAD' }),
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-length'), String(apkBytes.length));

  const getRes = await route.GET(
    new Request('http://localhost:3000/api/downloads/android', { method: 'GET' }),
  );
  assert.equal(getRes.status, 200);
  const body = Buffer.from(await getRes.arrayBuffer());
  assert.deepEqual(body, apkBytes);
});

test('auth logout honors PUBLIC_URL_FILE via getEnvOrFile', async () => {
  const publicUrlFile = path.join(tmpDir, 'public_url');
  fs.writeFileSync(publicUrlFile, 'https://rsch.example.com\n', 'utf8');

  setEnv('PUBLIC_URL', undefined);
  setEnv('PUBLIC_URL_FILE', publicUrlFile);

  const { POST, GET, DELETE } = await import('../src/app/api/auth/logout/route');

  const postRes = await POST(
    new Request('http://localhost:3000/api/auth/logout', { method: 'POST' }),
  );
  assert.equal(postRes.status, 204);
  const setCookie = postRes.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /;\s*Secure\b/i);

  const getRes = await GET(
    new Request('http://localhost:3000/api/auth/logout', { method: 'GET' }),
  );
  assert.equal(getRes.status, 405);

  const delRes = await DELETE(
    new Request('http://localhost:3000/api/auth/logout', { method: 'DELETE' }),
  );
  assert.equal(delRes.status, 405);
});
