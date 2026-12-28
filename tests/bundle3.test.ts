import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-bundle3-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-bundle3-suite';
process.env.PUBLIC_URL = 'http://localhost:3000';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

import { closeDbConnections } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import type { RagActor } from '../src/lib/rag/types';

let migrations: Promise<void> | null = null;
async function ensureDb(): Promise<void> {
  if (!migrations) migrations = runMigrations();
  await migrations;
}

after(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('fe9ce28a: /api/health reports the real app version and image/git revision', async () => {
  const { GET } = await import('../src/app/api/health/route');

  const prevVersion = process.env.SERVICE_VERSION;
  const prevRevision = process.env.APP_REVISION;
  const prevGitSha = process.env.GIT_SHA;
  const prevCommitSha = process.env.COMMIT_SHA;

  const readBody = async () => {
    const res = await GET();
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, unknown>;
  };

  try {
    process.env.SERVICE_VERSION = '9.9.9';
    process.env.APP_REVISION = 'rev-abcd1234';
    let body = await readBody();
    assert.equal(body.version, '9.9.9');
    assert.equal(body.revision, 'rev-abcd1234');

    delete process.env.APP_REVISION;
    process.env.GIT_SHA = 'deadbeef';
    body = await readBody();
    assert.equal(body.revision, 'deadbeef');

    delete process.env.GIT_SHA;
    process.env.COMMIT_SHA = 'c0ffee';
    body = await readBody();
    assert.equal(body.revision, 'c0ffee');

    delete process.env.COMMIT_SHA;
    delete process.env.SERVICE_VERSION;

    const pkg = (await import('../package.json')) as { version: string };
    body = await readBody();
    assert.match(String(body.version), /^\d+\.\d+\.\d+$/);
    assert.equal(body.version, pkg.version);
    assert.equal(body.revision, '');
    assert.equal(body.service, 'af-rsch');
    assert.ok(typeof body.uptimeSeconds === 'number');
  } finally {
    if (prevVersion === undefined) delete process.env.SERVICE_VERSION;
    else process.env.SERVICE_VERSION = prevVersion;
    if (prevRevision === undefined) delete process.env.APP_REVISION;
    else process.env.APP_REVISION = prevRevision;
    if (prevGitSha === undefined) delete process.env.GIT_SHA;
    else process.env.GIT_SHA = prevGitSha;
    if (prevCommitSha === undefined) delete process.env.COMMIT_SHA;
    else process.env.COMMIT_SHA = prevCommitSha;
  }
});

test('1ad22afa: placeholder LOCAL_ADMIN_PASSWORD is rejected in production', async () => {
  const { assertProductionSecrets } = await import('../src/lib/config/secrets');

  const validSecret = 'a'.repeat(64);
  const validKey = 'b'.repeat(64);

  for (const placeholder of [
    'change-me',
    'change-me-please',
    'replace-with-anything',
    'changeme',
    'placeholder',
  ]) {
    assert.throws(
      () =>
        assertProductionSecrets({
          NODE_ENV: 'production',
          AUTH_SESSION_SECRET: validSecret,
          APP_ENCRYPTION_KEY: validKey,
          LOCAL_ADMIN_PASSWORD: placeholder,
        }),
      /LOCAL_ADMIN_PASSWORD|placeholder/i,
      `"${placeholder}" must be rejected`,
    );
  }

  // A real (non-placeholder, sufficiently long) password is accepted.
  assert.doesNotThrow(() =>
    assertProductionSecrets({
      NODE_ENV: 'production',
      AUTH_SESSION_SECRET: validSecret,
      APP_ENCRYPTION_KEY: validKey,
      LOCAL_ADMIN_PASSWORD: 'correct-horse-battery-staple',
    }),
  );

  // Unset LOCAL_ADMIN_PASSWORD remains optional.
  assert.doesNotThrow(() =>
    assertProductionSecrets({
      NODE_ENV: 'production',
      AUTH_SESSION_SECRET: validSecret,
      APP_ENCRYPTION_KEY: validKey,
    }),
  );
});

test('8fe98ef1: upload extension and MIME whitelists are enforced', async () => {
  const {
    getUploadExtension,
    validateUploadFileType,
    ALLOWED_UPLOAD_EXTENSIONS,
    ALLOWED_UPLOAD_MIME_TYPES,
  } = await import('../src/lib/utils/uploadLimits');

  assert.equal(getUploadExtension('report.PDF'), 'pdf');
  assert.equal(getUploadExtension('nested/dir/notes.md'), 'md');
  assert.equal(getUploadExtension('noextension'), '');

  for (const [name, type] of [
    ['notes.md', 'text/markdown'],
    ['readme.markdown', 'text/markdown'],
    ['notes.txt', 'text/plain'],
    ['paper.pdf', 'application/pdf'],
    ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['shot.PNG', 'image/png'],
    ['photo.jpg', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg'],
    ['img.webp', 'image/webp'],
    ['clip.mp3', 'audio/mpeg'],
    ['clip.wav', 'audio/wav'],
    ['clip.mp4', 'audio/mp4'],
    ['clip.m4a', 'audio/x-m4a'],
    ['clip.ogg', 'audio/ogg'],
    ['clip.webm', 'audio/webm'],
  ] as const) {
    assert.equal(
      validateUploadFileType({ name, type }),
      null,
      `${name} (${type}) must be allowed`,
    );
  }

  // Disallowed extensions are rejected even when the declared MIME is allowed.
  for (const [name, type] of [
    ['evil.exe', 'text/plain'],
    ['page.html', 'text/plain'],
    ['page.htm', 'text/plain'],
    ['payload.php', 'application/pdf'],
    ['script.svg', 'image/png'],
    ['archive.zip', 'application/pdf'],
    ['noextension', 'text/plain'],
  ] as const) {
    const rejection = validateUploadFileType({ name, type });
    assert.ok(rejection, `${name} must be rejected`);
    assert.equal((rejection as Error & { code: string }).code, 'unsupported_file_type');
  }

  // Disallowed MIME types are rejected even with an allowed extension.
  for (const [name, type] of [
    ['notes.txt', 'application/octet-stream'],
    ['paper.pdf', 'text/html'],
    ['photo.png', 'image/svg+xml'],
    ['notes.txt', ''],
  ] as const) {
    const rejection = validateUploadFileType({ name, type });
    assert.ok(rejection, `${name} (${type}) must be rejected`);
    assert.equal((rejection as Error & { code: string }).code, 'unsupported_file_type');
  }

  assert.ok(ALLOWED_UPLOAD_EXTENSIONS.has('txt'));
  assert.ok(ALLOWED_UPLOAD_MIME_TYPES.has('text/plain'));
});

test('b7758352: rsch_web_fetch refuses private addresses and requires scrape scope', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const actor: RagActor = {
    userId: 'u-bundle3',
    groups: ['auditors'],
    role: 'user',
    oidcEnabled: false,
    tenantId: 'default',
  };
  const tools = createAfRschMcpTools({ actor, authMethod: 'api_key' });
  const fetchTool = tools.find((t: { name: string }) => t.name === 'rsch_web_fetch');
  assert.ok(fetchTool, 'rsch_web_fetch tool not found');

  const { results } = (await (fetchTool as any).handler(
    { urls: ['http://127.0.0.1:8080/', 'http://169.254.169.254/latest/meta-data'] },
    {},
  )) as { results: { backend: string; error?: string }[] };
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.backend, 'blocked');
    assert.match(String(result.error), /^Blocked:/);
  }
  assert.deepEqual(
    Array.from((fetchTool as unknown as { scopes: readonly string[] }).scopes),
    ['scrape'],
  );
});

test('b7758352: group-visibility af-audits collection admits auditors and denies outsiders', async () => {
  await ensureDb();
  const { createCollection, listAccessibleCollections, canReadCollection, canWriteCollection } =
    await import('../src/lib/rag/service');

  const owner: RagActor = {
    userId: 'owner-user',
    groups: ['auditors'],
    role: 'admin',
    oidcEnabled: false,
    tenantId: 'default',
  };
  const collection = await createCollection(
    {
      name: 'af-audits',
      slug: `af-audits-${crypto.randomBytes(3).toString('hex')}`,
      visibility: 'group',
      allowedGroups: ['auditors'],
    },
    owner,
  );
  assert.equal(collection.visibility, 'group');
  assert.deepEqual(collection.allowedGroups, ['auditors']);

  // af-keys style caller: bearer-introspected identity with groups propagated.
  const afKeysAuditor: RagActor = {
    userId: null,
    subject: 'af-keys:auditor-agent',
    groups: ['auditors'],
    role: 'user',
    oidcEnabled: false,
    tenantId: 'default',
  };
  // Local caller: session/local-user identity.
  const localAuditor: RagActor = {
    userId: 'local-auditor-1',
    groups: ['auditors'],
    role: 'user',
    oidcEnabled: false,
    tenantId: 'default',
  };

  for (const actor of [afKeysAuditor, localAuditor]) {
    assert.ok(
      canReadCollection(collection, actor),
      'auditor (af-keys or local) can read the group collection',
    );
    assert.ok(
      canWriteCollection(collection, actor),
      'auditor (af-keys or local) can write the group collection',
    );
  }

  const listedForAuditor = await listAccessibleCollections(localAuditor);
  assert.ok(
    listedForAuditor.some((c) => c.slug === collection.slug),
    'auditor sees the af-audits collection',
  );

  const outsider: RagActor = {
    userId: 'outsider-1',
    groups: ['other'],
    role: 'user',
    oidcEnabled: false,
    tenantId: 'default',
  };
  assert.ok(!canReadCollection(collection, outsider));
  assert.ok(!canWriteCollection(collection, outsider));
  const listedForOutsider = await listAccessibleCollections(outsider);
  assert.ok(
    !listedForOutsider.some((c) => c.slug === collection.slug),
    'non-auditor cannot see the af-audits collection',
  );
});
