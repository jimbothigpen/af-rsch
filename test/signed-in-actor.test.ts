import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-signed-in-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.AF_RSCH_DB_BACKEND = 'sqlite';
delete process.env.DATABASE_URL;
process.env.AUTH_MODE = 'local';
process.env.OIDC_ENABLED = 'false';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-signed-in-actor';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

let userId: string;
let headers: Record<string, string>;

/** The scripted model: one proposal by tool call, then a closing answer. */
const model = http.createServer((req, res) => {
  let text = '';
  req.on('data', (chunk) => (text += chunk));
  req.on('end', () => {
    const answered = JSON.parse(text).messages.some(
      (m: { role: string }) => m.role === 'tool',
    );
    const call = {
      id: 'call-1',
      type: 'function',
      function: {
        name: 'propose_config_diff',
        arguments: JSON.stringify({
          diffs: [{ key: 'search', after: '{"searxngURL":"http://p.test"}' }],
        }),
      },
    };
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        id: 'scripted',
        object: 'chat.completion',
        created: 0,
        model: 'scripted',
        choices: [
          {
            index: 0,
            finish_reason: answered ? 'stop' : 'tool_calls',
            message: answered
              ? { role: 'assistant', content: 'Proposed.' }
              : { role: 'assistant', content: null, tool_calls: [call] },
          },
        ],
      }),
    );
  });
});

beforeAll(async () => {
  // Set before the app is imported: it builds a provider from these.
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
  const { port } = model.address() as AddressInfo;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_API_KEY = 'scripted';
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { default: configManager } = await import('../src/lib/config');
  await configManager.hydrateFromDatabase(true);
  const { getLocalUserStore } = await import('../src/lib/auth/local');
  const { getSessionManager, SESSION_COOKIE_NAME } = await import(
    '../src/lib/auth/session'
  );
  const store = await getLocalUserStore();
  assert.ok(store);
  const user = await store.createUser({
    username: 'signed-in-admin',
    passwordHash: 'unused-hash',
    role: 'admin',
  });
  userId = user.id;
  const { token } = await getSessionManager(process.env, 3600).create({
    sub: user.id,
    role: 'admin',
    roles: ['admin'],
    tenantId: 'default',
    authMethod: 'local',
  });
  headers = {
    'content-type': 'application/json',
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    origin: 'http://localhost:3000',
  };
});

afterAll(async () => {
  model.close();
  const { getRedisClient } = await import('../src/lib/cache');
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState } = await import('../src/lib/db/migrate');
  getRedisClient()?.disconnect();
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function req(url: string, method: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

async function ok(res: Response): Promise<void> {
  assert.equal(res.status, 200, await res.clone().text());
}

/** The actors of the stored audit rows for `resource`, once one is written. */
async function auditActors(resource: string): Promise<Array<string | null>> {
  const { listAuditLogs } = await import('../src/lib/audit/logger');
  return vi.waitFor(async () => {
    const rows = (await listAuditLogs(100)).filter(
      (row) => row.resourceType === resource,
    );
    assert.ok(rows.length > 0, `no audit row for ${resource}`);
    return [...new Set(rows.map((row) => row.actor))];
  });
}

test('settings: the signed-in user is the audit actor', async () => {
  const { PATCH } = await import('../src/app/api/settings/route');
  await ok(
    await PATCH(
      req('/api/settings', 'PATCH', { setupComplete: { value: true } }),
    ),
  );
  assert.deepEqual(await auditActors('/api/settings'), [userId]);
});

test('preferences: the signed-in user is the audit actor', async () => {
  const { PATCH } = await import('../src/app/api/user/preferences/route');
  await ok(
    await PATCH(
      req('/api/user/preferences', 'PATCH', {
        instructions: 'be brief',
        measurementUnits: 'metric',
      }),
    ),
  );
  assert.deepEqual(await auditActors('/api/user/preferences'), [userId]);
});

test('infrastructure: the signed-in user is the audit actor', async () => {
  const { PATCH } = await import('../src/app/api/infra-settings/route');
  await ok(
    await PATCH(
      req('/api/infra-settings', 'PATCH', { redis: { keyPrefix: 'actor:' } }),
    ),
  );
  assert.deepEqual(await auditActors('/api/infra-settings'), [userId]);
});

test('agents: the signed-in user is the audit actor', async () => {
  const { PATCH } = await import('../src/app/api/agents/[key]/route');
  await ok(
    await PATCH(req('/api/agents/settings', 'PATCH', { enabled: true })),
  );
  assert.deepEqual(await auditActors('/api/agents'), [userId]);
});

test('model roles: the signed-in user is the audit actor', async () => {
  const { PUT } = await import('../src/app/api/model-roles/route');
  await ok(
    await PUT(
      req('/api/model-roles', 'PUT', {
        roles: {
          agent: {
            enabled: true,
            failOpen: false,
            targets: [{ modelKey: 'scripted' }],
          },
        },
      }),
    ),
  );
  assert.deepEqual(await auditActors('/api/model-roles'), [userId]);
});

test('assistant: the signed-in user decides their proposal and is audited', async () => {
  const chat = await import('../src/app/api/assistant/chat/route');
  const reject = await import(
    '../src/app/api/assistant/proposals/[id]/reject/route'
  );
  const res = await chat.POST(
    req('/api/assistant/chat', 'POST', { input: 'Configure setting search.searxngURL' }),
  );
  await ok(res.clone());
  const stream = await res.text();
  const data = /event: proposal\ndata: (.*)/.exec(stream)?.[1];
  assert.ok(data, stream);
  const { id } = JSON.parse(data);
  await ok(
    await reject.POST(
      req(`/api/assistant/proposals/${id}/reject`, 'POST', {}),
    ),
  );
  assert.deepEqual(await auditActors('/api/assistant'), [userId]);
});
