import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { ThemeProvider } from '@agent-fabric/core/ui';

const { tmpDir, postgresUrl, databaseName } = await vi.hoisted(async () => {
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-assistant-'));
process.env.DATA_DIR = tmpDir;
const postgresUrl = process.env.PROVIDER_TEST_POSTGRES_URL;
const databaseName = `assistant_${process.pid}`;
if (postgresUrl) {
  const url = new URL(postgresUrl);
  url.pathname = `/${databaseName}`;
  process.env.DATABASE_URL = url.href;
}
process.env.DB_BACKEND = postgresUrl ? 'postgres' : 'sqlite';
process.env.AF_RSCH_DB_BACKEND = process.env.DB_BACKEND;
if (postgresUrl) {
  process.env.DB_SSL = 'disable';
} else delete process.env.DATABASE_URL;
process.env.AUTH_MODE = 'local';
process.env.AUTH_SESSION_SECRET = 'assistant-suite-session-secret-0123456789abcdef';
process.env.OIDC_ENABLED = 'false';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = process.env.REDIS_URL ? 'true' : 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
return { tmpDir, postgresUrl, databaseName };
});
const BASE = 'http://localhost:3000';
const PROPOSED = 'http://proposed.test:4000';

let adminKey = '';
let viewerKey = '';
let modelCalls = 0;
/** A setting the model reads before it answers, and all it was sent. */
let readKey = '';
let modelSaw = '';
/** What the next proposal changes. */
let diff = { key: 'search', after: JSON.stringify({ searxngURL: PROPOSED }) };

function request(url: string, key: string, body?: unknown, method = 'POST') {
  return new Request(`${BASE}${url}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function settings(): Promise<string> {
  const { GET } = await import('../src/app/api/settings/route');
  const res = await GET(request('/api/settings', adminKey, undefined, 'GET'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { values?: unknown; settings?: unknown };
  return JSON.stringify(body);
}

async function chat(key: string) {
  const { POST } = await import('../src/app/api/assistant/chat/route');
  return POST(
    request('/api/assistant/chat', key, {
      input: 'Configure setting search.searxngURL',
    }),
  );
}

/** Runs one chat and returns the id of the proposal it streamed. */
async function propose(): Promise<string> {
  const res = await chat(adminKey);
  assert.equal(res.status, 200);
  const stream = await res.text();
  const data = /event: proposal\ndata: (.*)/.exec(stream)?.[1];
  assert.ok(data, stream);
  return JSON.parse(data).id;
}

async function decide(action: 'apply' | 'reject', id: string, key: string) {
  const route =
    action === 'apply'
      ? await import('../src/app/api/assistant/proposals/[id]/apply/route')
      : await import('../src/app/api/assistant/proposals/[id]/reject/route');
  return route.POST(
    request(`/api/assistant/proposals/${id}/${action}`, key),
  );
}

/** The scripted model: one proposal by tool call, then a closing answer. */
const model = http.createServer((req, res) => {
  let text = '';
  req.on('data', (chunk) => (text += chunk));
  req.on('end', () => {
    modelCalls++;
    modelSaw += text;
    const answered = JSON.parse(text).messages.some(
      (m: { role: string }) => m.role === 'tool',
    );
    const read = {
      id: 'call-0',
      type: 'function',
      function: {
        name: 'read_setting',
        arguments: JSON.stringify({ key: readKey }),
      },
    };
    const call = {
      id: 'call-1',
      type: 'function',
      function: {
        name: 'propose_config_diff',
        arguments: JSON.stringify({ diffs: [diff] }),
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
              : { role: 'assistant', content: null, tool_calls: [readKey ? read : call] },
          },
        ],
      }),
    );
  });
});

beforeAll(async () => {
  if (postgresUrl) {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${databaseName}`);
    await admin.end();
  }
  // Set before the app is imported: it builds a provider from these.
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
  const { port } = model.address() as AddressInfo;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1`;
  process.env.OPENAI_API_KEY = 'scripted';
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { getCoreDbClient, getDbBackend } = await import('../src/lib/db/client');
  assert.equal(getCoreDbClient().backend, postgresUrl ? 'postgres' : 'sqlite');
  assert.equal(getDbBackend(), getCoreDbClient().backend);
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  adminKey = (
    await createApiKey({ name: 'admin', scopes: ['rsch:admin'] }, SYSTEM_ADMIN_ACTOR)
  ).token;
  viewerKey = (
    await createApiKey({ name: 'viewer', scopes: ['rsch:search:read'] }, SYSTEM_ADMIN_ACTOR)
  ).token;

  const { default: configManager } = await import('../src/lib/config');
  await configManager.hydrateFromDatabase(true);
  await configManager.updateConfig('modelRoles', {
    agent: {
      enabled: true,
      failOpen: false,
      targets: [{ modelKey: 'scripted' }],
    },
  });

});

afterAll(async () => {
  const { getRedisClient } = await import('../src/lib/cache');
  const { closeDbConnections } = await import('../src/lib/db/client');
  model.close();
  // With Redis the settings listen for changes on their own connection.
  const { default: configManager } = await import('../src/lib/config');
  (configManager as unknown as { unsubscribeInvalidation: (() => void) | null }).unsubscribeInvalidation?.();
  getRedisClient()?.disconnect();
  await closeDbConnections();
  if (postgresUrl) {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: postgresUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    await admin.end();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a proposal changes nothing until it is applied', async () => {
  const before = await settings();
  const id = await propose();
  assert.ok(modelCalls >= 2);
  assert.equal(await settings(), before);
  assert.ok(!before.includes(PROPOSED));

  const applied = await decide('apply', id, adminKey);
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.ok((await settings()).includes(PROPOSED));
  const { default: configManager } = await import('../src/lib/config');
  assert.equal(configManager.getConfig('search.searxngURL'), PROPOSED);
  assert.equal((await decide('apply', id, adminKey)).status, 409);

  const { default: cm } = await import('../src/lib/config');
  await cm.updateConfig('search', { searxngURL: 'http://original.test' });
});

test('reject leaves every setting as it was', async () => {
  const before = await settings();
  const id = await propose();
  const rejected = await decide('reject', id, adminKey);
  assert.equal(rejected.status, 200, await rejected.clone().text());
  assert.equal((await decide('apply', id, adminKey)).status, 409);
  assert.equal(await settings(), before);
});

test('a viewer gets 403 and a caller without a key 401', async () => {
  const before = await settings();
  const id = await propose();
  const calls = modelCalls;
  assert.equal((await chat(viewerKey)).status, 403);
  assert.equal((await decide('apply', id, viewerKey)).status, 403);
  assert.equal((await decide('reject', id, viewerKey)).status, 403);
  assert.equal((await chat('')).status, 401);
  assert.equal(modelCalls, calls);
  assert.equal(await settings(), before);

  const agents = await import('../src/app/api/agents/route');
  const agent = await import('../src/app/api/agents/[key]/route');
  assert.equal(
    (await agents.GET(request('/api/agents', viewerKey, undefined, 'GET'))).status,
    403,
  );
  assert.equal(
    (
      await agent.PATCH(
        request('/api/agents/settings', viewerKey, { enabled: false }, 'PATCH'),
      )
    ).status,
    403,
  );
});

test('an assistant turned off in /api/agents stays off until turned on', async () => {
  const agents = await import('../src/app/api/agents/route');
  const agent = await import('../src/app/api/agents/[key]/route');
  const { default: configManager } = await import('../src/lib/config');
  const patch = (enabled: boolean) =>
    agent.PATCH(
      request('/api/agents/settings', adminKey, { enabled }, 'PATCH'),
    );
  const enabled = async () => {
    const res = await agents.GET(
      request('/api/agents', adminKey, undefined, 'GET'),
    );
    assert.equal(res.status, 200);
    return (await res.json()).agents.find((a: { key: string; enabled: boolean }) => a.key === 'settings')
      .enabled;
  };

  assert.equal((await patch(false)).status, 200);
  assert.equal(await enabled(), false);
  assert.equal((await chat(adminKey)).status, 409);

  // Another settings write must not bring the old agent state back.
  assert.equal((await patch(true)).status, 200);
  await configManager.updateConfig('search', { searxngURL: 'http://x.test' });
  await configManager.hydrateFromDatabase(true);
  assert.equal(await enabled(), true);
  assert.equal(configManager.getConfig('agent'), undefined);
  assert.equal(configManager.getConfig('extra'), undefined);
});

test('no secret of a saved document reaches the model', async () => {
  const { default: configManager } = await import('../src/lib/config');
  await configManager.updateConfig('webhooks', {
    url: 'http://hooks.test',
    signingSecret: 'hidden-signing-secret',
  });
  readKey = 'extra';
  modelSaw = '';
  const res = await chat(adminKey);
  assert.equal(res.status, 200);
  await res.text();
  readKey = '';
  assert.ok(modelSaw.includes('hooks.test'), 'the model read the setting');
  assert.ok(!modelSaw.includes('hidden-signing-secret'));
});

test('apply keeps a secret the model saw only masked', async () => {
  const { default: configManager } = await import('../src/lib/config');
  diff = {
    key: 'extra',
    after: JSON.stringify({
      webhooks: { url: 'http://new.test', signingSecret: '********' },
    }),
  };
  const res = await decide('apply', await propose(), adminKey);
  assert.equal(res.status, 200, await res.clone().text());
  await configManager.hydrateFromDatabase(true);
  assert.equal(configManager.getConfig('webhooks.url'), 'http://new.test');
  const { getCoreDbClient } = await import('../src/lib/db/client');
  const { createDbConfigStore } = await import('@agent-fabric/core/config');
  const rows = await createDbConfigStore(getCoreDbClient()).loadAll();
  const stored = rows.find((row) => row.key === 'extra')!.value;
  assert.ok(!stored.includes('hidden-signing-secret'), 'encrypted at rest');
  assert.ok(!stored.includes('********'), 'the mask was not saved');
  assert.equal(
    configManager.getConfig('webhooks.signingSecret'),
    'hidden-signing-secret',
  );
});

test('PATCH /api/settings keeps a masked secret too', async () => {
  const { PATCH } = await import('../src/app/api/settings/route');
  const res = await PATCH(
    request(
      '/api/settings',
      adminKey,
      {
        extra: {
          webhooks: { url: 'http://patched.test', signingSecret: '********' },
        },
      },
      'PATCH',
    ),
  );
  assert.equal(res.status, 200, await res.clone().text());
  const { default: configManager } = await import('../src/lib/config');
  await configManager.hydrateFromDatabase(true);
  assert.equal(
    configManager.getConfig('webhooks.signingSecret'),
    'hidden-signing-secret',
  );
});

test('the chat reports a missing model for the agent role', async () => {
  const { default: configManager } = await import('../src/lib/config');
  await configManager.updateConfig('modelRoles', {});
  const res = await chat(adminKey);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'no_model_for_role');
});

test('the menu has the assistant and /assistant is core\'s page', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: Page } = await import('../src/app/assistant/page');
  const { default: RschShell } = await import('../src/components/RschShell');
  const element = Page() as unknown as {
    type: { name: string };
    props: { children: { type: { name: string } } };
  };
  assert.equal(element.type.name, 'PageGate');
  assert.equal(element.props.children.type.name, 'AssistantPage');
  const html = renderToStaticMarkup(
    React.createElement(
      ThemeProvider,
      null,
      React.createElement(RschShell, {
      service: { slug: 'af-rsch', name: 'af-rsch', version: '0' },
      nav: [{ id: 'home', label: 'Home', href: '/' }],
      user: null,
      } as unknown as React.ComponentProps<typeof RschShell>),
    ),
  );
  assert.ok(html.includes('href="/assistant"'), html);
});
