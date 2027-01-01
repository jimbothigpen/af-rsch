import { afterAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import * as http from 'node:http';
import type * as net from 'node:net';
import { eq } from 'drizzle-orm';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-audit-pass2-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-audit-pass2-suite';
  process.env.PUBLIC_URL = 'http://localhost:3000';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  return { tmpDir };
});

import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import {
  closeDbConnections,
  getSqliteDb,
} from '../src/lib/db/client';
import {
  migrateLegacyLocalAdminOwnership,
  resetMigrationsState,
  runMigrations,
} from '../src/lib/db/migrate';
import {
  apiKeys,
  chats,
  mcpClientServers,
  researchCollections,
  researchJobs,
  uploadFiles,
  users,
} from '../src/lib/db/schema.sqlite';
import {
  authenticateApiKey,
  generateApiKeyToken,
  hashApiKey,
} from '../src/lib/auth/apiKeys';
import { getLocalUserStore } from '../src/lib/auth/local';
import { hashPassword } from '@agent-fabric/core/auth';
import {
  getLocalUsersHandlers,
  getSessionManager,
  resolveSessionSecret,
} from '../src/lib/auth/session';
import {
  assertProductionSecrets,
  assertNoBaoRefs,
  decryptString,
  decryptStringAsync,
  encryptString,
  hasBaoResolver,
  registerBaoResolver,
  resolveBaoRef,
  UnresolvedBaoRefError,
  unregisterBaoResolver,
} from '../src/lib/config/secrets';
import {
  createPlaywrightSsrfWebSocketHandler,
  PlaywrightScraper,
} from '../src/lib/scraper/playwrightScraper';
import { listAuditLogs } from '../src/lib/audit/logger';
import { parseMultipartWithLimit } from '../src/lib/utils/uploadLimits';

let migrated: Promise<void> | null = null;
function ensureDb(): Promise<void> {
  if (!migrated) migrated = runMigrations();
  return migrated;
}

test('F31: migrateLegacyLocalAdminOwnership migrates legacy 04782d2 local-admin owner IDs idempotently', async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  const db = getSqliteDb();
  const legacyId = `legacy-${crypto.randomUUID()}`;
  const username = 'legacy-admin';
  const targetId = `env:${username}`;
  const nowDate = new Date();

  await db.insert(users).values({
    id: legacyId,
    oidcSubject: `local:${username}`,
    issuer: 'local',
    username,
    email: null,
    displayName: username,
    groups: ['local-admins'],
    role: 'admin',
    preferences: {},
    createdAt: nowDate,
    updatedAt: nowDate,
    lastLoginAt: nowDate,
  });

  const chatId = `chat-${crypto.randomUUID()}`;
  const mcpId = `mcp-${crypto.randomUUID()}`;
  const colId = `col-${crypto.randomUUID()}`;
  const jobId = `job-${crypto.randomUUID()}`;
  const fileId = `file-${crypto.randomUUID()}`;
  const keyId = `key-${crypto.randomUUID()}`;

  await db.insert(chats).values({
    id: chatId,
    title: 'Legacy Chat',
    createdAt: nowDate,
    sources: [],
    files: [],
    userId: legacyId,
    tenantId: 'default',
  });

  await db.insert(mcpClientServers).values({
    id: mcpId,
    name: 'Legacy MCP',
    url: 'https://mcp.example.com',
    ownerSubject: legacyId,
    createdAt: nowDate,
    updatedAt: nowDate,
    tenantId: 'default',
  });

  await db.insert(researchCollections).values({
    id: colId,
    slug: `legacy-col-${crypto.randomUUID().slice(0, 8)}`,
    name: 'Legacy Collection',
    ownerUserId: legacyId,
    visibility: 'private',
    allowedGroups: [],
    createdAt: nowDate,
    updatedAt: nowDate,
    tenantId: 'default',
  });

  await db.insert(researchJobs).values({
    id: jobId,
    chatId,
    messageId: null,
    userId: legacyId,
    createdBy: legacyId,
    query: 'test',
    effort: 'fast',
    status: 'completed',
    createdAt: nowDate,
    updatedAt: nowDate,
    tenantId: 'default',
  });

  await db.insert(uploadFiles).values({
    id: fileId,
    name: 'legacy.txt',
    userId: legacyId,
    createdAt: nowDate,
    tenantId: 'default',
  });

  const rawToken = generateApiKeyToken();
  await db.insert(apiKeys).values({
    id: keyId,
    userId: legacyId,
    name: 'legacy-key',
    keyPrefix: rawToken.slice(0, 18),
    keyHash: hashApiKey(rawToken),
    scopes: ['rsch:search:read'],
    rateLimitRpm: 60,
    createdAt: nowDate,
    updatedAt: nowDate,
    tenantId: 'default',
  });

  process.env.LOCAL_ADMIN_USERNAME = username;
  try {
    await migrateLegacyLocalAdminOwnership();
    // Run a second time to verify idempotency.
    await migrateLegacyLocalAdminOwnership();
  } finally {
    delete process.env.LOCAL_ADMIN_USERNAME;
  }

  const [chatRow] = await db.select().from(chats).where(eq(chats.id, chatId));
  const [mcpRow] = await db
    .select()
    .from(mcpClientServers)
    .where(eq(mcpClientServers.id, mcpId));
  const [colRow] = await db
    .select()
    .from(researchCollections)
    .where(eq(researchCollections.id, colId));
  const [jobRow] = await db
    .select()
    .from(researchJobs)
    .where(eq(researchJobs.id, jobId));
  const [fileRow] = await db
    .select()
    .from(uploadFiles)
    .where(eq(uploadFiles.id, fileId));
  const [keyRow] = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.id, keyId));

  assert.equal(chatRow?.userId, null);
  assert.equal(chatRow?.ownerSubject, targetId);
  assert.equal(mcpRow?.ownerSubject, targetId);
  assert.equal(colRow?.ownerUserId, targetId);
  assert.equal(jobRow?.userId, null);
  assert.equal(jobRow?.createdBy, targetId);
  assert.equal(fileRow?.userId, targetId);
  assert.equal(keyRow?.userId, null);
  assert.equal(keyRow?.createdBy, targetId);
});

test('F15: getLocalUsersHandlers wires auditStore to logAuditEvent for create, role change, disable, and password reset', async () => {
  await ensureDb();

  process.env.LOCAL_ADMIN_USERNAME = 'audit-admin';
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword('very-strong-admin-password-123');
  try {
    const handlers = await getLocalUsersHandlers();
    assert.ok(handlers, 'expected local users handlers');

    const sessionManager = getSessionManager();
    const { setCookie } = await sessionManager.create({
      sub: 'env:audit-admin',
      tenantId: 'default',
      roles: ['admin'],
      authMethod: 'local',
      username: 'audit-admin',
    });
    const cookieHeader = setCookie.split(';')[0];
    assert.ok(cookieHeader);

    const headers = {
      cookie: cookieHeader,
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
    };

    const createRes = await handlers.create(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          username: 'managed-user',
          password: 'initial-password-123',
          role: 'user',
        }),
      }),
    );
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { user: { id: string } };
    const targetId = created.user.id;

    const patchRes = await handlers.update(
      new Request(`http://localhost:3000/api/auth/local-users/${targetId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ role: 'admin', isActive: false }),
      }),
      targetId,
    );
    assert.equal(patchRes.status, 200);

    const resetRes = await handlers.resetPassword(
      new Request(
        `http://localhost:3000/api/auth/local-users/${targetId}/reset-password`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ newPassword: 'reset-password-456' }),
        },
      ),
      targetId,
    );
    assert.equal(resetRes.status, 200);

    // Allow fire-and-forget persistAuditRow microtasks to flush.
    await new Promise((r) => setTimeout(r, 50));

    const logs = await listAuditLogs(50, 'default');
    const userLogs = logs.filter(
      (l) =>
        l.resourceId === targetId ||
        (l.resourceType && l.resourceType.includes(targetId)) ||
        l.action.includes('local_user'),
    );
    assert.ok(
      userLogs.length >= 3,
      `expected >= 3 audit log rows for local user lifecycle, got ${userLogs.length}`,
    );
  } finally {
    delete process.env.LOCAL_ADMIN_USERNAME;
    delete process.env.LOCAL_ADMIN_PASSWORD_HASH;
  }
});

test('F09: authenticateApiKey caps OIDC user role when demoted in users table', async () => {
  await ensureDb();

  const db = getSqliteDb();
  const oidcUserId = `oidc-demoted-${crypto.randomUUID()}`;
  const nowDate = new Date();

  await db.insert(users).values({
    id: oidcUserId,
    oidcSubject: `sub-${oidcUserId}`,
    issuer: 'https://idp.example.com',
    username: 'demoted-oidc-user',
    email: 'demoted@example.com',
    displayName: 'Demoted User',
    groups: ['users'],
    role: 'user',
    preferences: {},
    createdAt: nowDate,
    updatedAt: nowDate,
    lastLoginAt: nowDate,
  });

  const token = generateApiKeyToken();
  await db.insert(apiKeys).values({
    id: `key-${crypto.randomUUID()}`,
    userId: oidcUserId,
    name: 'oidc-demoted-key',
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes: ['rsch:search:read', 'rsch:admin'],
    rateLimitRpm: 600,
    createdAt: nowDate,
    updatedAt: nowDate,
    tenantId: 'default',
  });

  // Verify localStore does not have this OIDC user.
  const localStore = await getLocalUserStore();
  assert.equal(await localStore?.findById?.(oidcUserId, 'default'), null);

  const auth = await authenticateApiKey(
    new Request('http://localhost:3000/api/searches', {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(auth.ok, true);
  if (auth.ok) {
    assert.equal(auth.actor.role, 'user');
    assert.equal(auth.actor.scopes?.includes('rsch:admin'), false);
    assert.equal(auth.actor.scopes?.includes('rsch:search:read'), true);
  }
});

test('F16: parseMultipartWithLimit enforces MAX_UPLOAD_BYTES without Content-Length', async () => {
  const boundary = '----af-rsch-test-boundary';
  const payload = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="big.bin"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n` +
      `${'x'.repeat(2048)}\r\n` +
      `--${boundary}--\r\n`,
  );

  // Streamed body with NO Content-Length header exceeding 1024 bytes.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload.subarray(0, 600));
      controller.enqueue(payload.subarray(600));
      controller.close();
    },
  });

  const req = new Request('http://localhost:3000/api/uploads', {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body: stream,
    // @ts-expect-error Node fetch requires duplex for ReadableStream bodies.
    duplex: 'half',
  });
  assert.equal(req.headers.get('content-length'), null);

  const rejected = await parseMultipartWithLimit(req, 1024);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.response.status, 413);
    const body = (await rejected.response.json()) as { error?: string };
    assert.equal(body.error, 'payload_too_large');
  }

  // Streamed body within limit without Content-Length parses FormData cleanly.
  const smallPayload = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="note"\r\n\r\n` +
      `hello\r\n` +
      `--${boundary}--\r\n`,
  );
  const smallStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(smallPayload);
      controller.close();
    },
  });
  const okReq = new Request('http://localhost:3000/api/uploads', {
    method: 'POST',
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    body: smallStream,
    // @ts-expect-error Node fetch requires duplex for ReadableStream bodies.
    duplex: 'half',
  });
  const accepted = await parseMultipartWithLimit(okReq, 4096);
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(accepted.formData.get('note'), 'hello');
  }
});

test('F34: replace-with-* placeholder secrets are rejected in production', () => {
  const validSecret = 'a'.repeat(64);
  const validKey = 'b'.repeat(64);

  assert.throws(
    () =>
      resolveSessionSecret({
        NODE_ENV: 'production',
        AUTH_SESSION_SECRET: 'replace-with-64-char-hex-secret',
      }),
    /placeholder/i,
  );
  assert.throws(
    () =>
      resolveSessionSecret({
        NODE_ENV: 'production',
        AUTH_SESSION_SECRET: 'REPLACE-WITH-64-CHAR-HEX-SECRET',
      }),
    /placeholder/i,
  );

  assert.throws(
    () =>
      assertProductionSecrets({
        NODE_ENV: 'production',
        AUTH_SESSION_SECRET: 'replace-with-64-char-hex-secret',
        APP_ENCRYPTION_KEY: validKey,
      }),
    /placeholder/i,
  );
  assert.throws(
    () =>
      assertProductionSecrets({
        NODE_ENV: 'production',
        AUTH_SESSION_SECRET: validSecret,
        APP_ENCRYPTION_KEY: 'replace-with-64-char-hex-key',
      }),
    /placeholder/i,
  );
  assert.throws(
    () =>
      assertProductionSecrets({
        NODE_ENV: 'production',
        AUTH_SESSION_SECRET: validSecret,
        APP_ENCRYPTION_KEY: 'Replace-With-64-Char-Hex-Key',
      }),
    /placeholder/i,
  );

  assert.doesNotThrow(() =>
    assertProductionSecrets({
      NODE_ENV: 'production',
      AUTH_SESSION_SECRET: validSecret,
      APP_ENCRYPTION_KEY: validKey,
    }),
  );
});

test('F35: createPlaywrightSsrfWebSocketHandler blocks internal/metadata WebSocket targets and allows public targets', async () => {
  const handler = createPlaywrightSsrfWebSocketHandler();

  for (const blockedUrl of [
    'ws://127.0.0.1:8080/ws',
    'wss://169.254.169.254/latest/meta-data',
    'ws://localhost:3000/ws',
    `wss://${[10, 0, 0, 5].join('.')}/internal`,
  ]) {
    let closed = false;
    let connected = false;
    await handler({
      url: () => blockedUrl,
      close: async () => {
        closed = true;
      },
      connectToServer: () => {
        connected = true;
      },
    });
    assert.equal(closed, true, `Expected ${blockedUrl} to be closed`);
    assert.equal(connected, false, `Expected ${blockedUrl} not to connect`);
  }

  let publicClosed = false;
  let publicConnected = false;
  await handler({
    url: () => 'wss://93.184.216.34/ws',
    close: async () => {
      publicClosed = true;
    },
    connectToServer: () => {
      publicConnected = true;
    },
  });
  assert.equal(publicClosed, false);
  assert.equal(publicConnected, true);
});

test('F22: decryptString fails closed on unresolvable bao: references', () => {
  unregisterBaoResolver();
  assert.equal(hasBaoResolver(), false);

  assert.throws(
    () => decryptString('bao:secret/af-rsch/app-token'),
    (err: unknown) => err instanceof UnresolvedBaoRefError,
    'bao: refs must fail closed without a resolver',
  );

  assert.throws(
    () => assertNoBaoRefs({ apiKey: 'bao:secret/af-rsch/app-token' }),
    (err: unknown) => err instanceof UnresolvedBaoRefError,
    'nested bao: refs must fail closed without a resolver',
  );

  // Non-bao values and non-encrypted values are untouched.
  assert.equal(decryptString('plain-text'), 'plain-text');
  assert.equal(decryptString(''), '');
});

test('F22: bao: references resolve via a registered resolver and encryptString stores refs verbatim', async () => {
  try {
    registerBaoResolver({
      resolveRef: async (ref: string) =>
        ref === 'bao:secret/af-rsch/app-token' ? 'resolved-secret' : ref,
    });

    assert.equal(hasBaoResolver(), true);
    assert.equal(await resolveBaoRef('bao:secret/af-rsch/app-token'), 'resolved-secret');
    assert.equal(await resolveBaoRef('not-a-ref'), 'not-a-ref');

    // encryptString must keep bao: refs verbatim (they are vault pointers,
    // not secrets to encrypt).
    assert.equal(encryptString('bao:secret/af-rsch/app-token'), 'bao:secret/af-rsch/app-token');
  } finally {
    unregisterBaoResolver();
  }

  await assert.rejects(
    resolveBaoRef('bao:secret/af-rsch/none'),
    (err: unknown) => err instanceof UnresolvedBaoRefError,
  );
});

test('F22b: sync decrypt paths fail closed on bao: refs even with a resolver registered', async () => {
  registerBaoResolver({
    resolveRef: async (ref: string) =>
      ref === 'bao:secret/af-rsch/app-token' ? 'resolved-secret' : ref,
  });
  try {
    assert.throws(
      () => decryptString('bao:secret/af-rsch/app-token'),
      (err: unknown) => err instanceof UnresolvedBaoRefError,
      'sync decryptString must always fail closed on bao: refs',
    );

    assert.throws(
      () => assertNoBaoRefs([{ apiKey: 'bao:secret/af-rsch/app-token' }]),
      (err: unknown) => err instanceof UnresolvedBaoRefError,
      'loaded documents must always fail closed on bao: refs',
    );

    // The async path still resolves via the registered resolver.
    assert.equal(
      await decryptStringAsync('bao:secret/af-rsch/app-token'),
      'resolved-secret',
    );
  } finally {
    unregisterBaoResolver();
  }
});

test('F26: live Chromium intercepts and blocks page-initiated WebSocket connections (SSRF)', { timeout: 120000 }, async () => {
  const httpModule = http;

  // Records every raw HTTP upgrade attempt and closes the socket.
  const wsConnections: string[] = [];
  const upgradeServer = httpModule.createServer(() => undefined);
  upgradeServer.on('upgrade', (req: http.IncomingMessage) => {
    wsConnections.push(req.url || '/');
    const sock = (req as unknown as { socket: net.Socket }).socket;
    sock.destroy();
  });

  await new Promise<void>((resolve) =>
    upgradeServer.listen(0, '127.0.0.1', () => resolve()),
  );
  const wsPort = (upgradeServer.address() as { port: number }).port;

  const pageServer = httpModule.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<!doctype html><html><body><h1>ws-ssrf</h1><script>
        const ws = new WebSocket('ws://127.0.0.1:${wsPort}/probe');
        ws.onopen = () => { document.title = 'ws-open'; };
        ws.onclose = (e) => { document.title = 'ws-closed ' + e.code + ' ' + e.reason; };
      </script></body></html>`,
    );
  });

  await new Promise<void>((resolve) =>
    pageServer.listen(0, '127.0.0.1', () => resolve()),
  );
  const pagePort = (pageServer.address() as { port: number }).port;

  // Allowlist the page host (`localhost`) only. The page opens a WebSocket to
  // `ws://127.0.0.1` which is NOT allowlisted, so the SSRF WebSocket handler
  // must close it before it reaches the upgrade server.
  process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS = 'localhost';
  delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
  try {
    const scraper = new PlaywrightScraper();
    // A failed launch must fail the test: with no browser, nothing could reach
    // the upgrade server and the assertion below would pass on its own.
    const page = await scraper.scrape(`http://localhost:${pagePort}/`, { timeoutMs: 90000 });

    // Allow any stray upgrade attempt to land before asserting.
    await new Promise((r) => setTimeout(r, 1500));

    // Chromium's Local Network Access check also refuses this socket, so only
    // the handler's close code and reason show that the SSRF guard acted.
    assert.match(page.rawHtml ?? '', /<title>ws-closed 1008 Blocked by SSRF policy<\/title>/);
    assert.equal(
      wsConnections.length,
      0,
      `expected the SSRF-guarded page to block all WebSocket upgrades, but ${wsConnections.length} reached the server: ${JSON.stringify(wsConnections)}`,
    );
  } finally {
    delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;
    await new Promise<void>((resolve) =>
      pageServer.close(() => resolve()),
    );
    await new Promise<void>((resolve) =>
      upgradeServer.close(() => resolve()),
    );
  }
});

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
