import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-913-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.AF_RSCH_DB_BACKEND = 'sqlite';
delete process.env.DATABASE_URL;
process.env.AUTH_MODE = 'open-dev';
process.env.OIDC_ENABLED = 'false';
process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY = 'settings-page-test-key-0123456789abcdef';
process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS = '127.0.0.1';

import configManager from '../src/lib/config';
import { getOidcConfig } from '../src/lib/auth/config';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import * as adminAuth from '../src/app/api/admin/auth/route';
import * as mcpList from '../src/app/api/mcp-servers/route';
import * as mcpOne from '../src/app/api/mcp-servers/[id]/route';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

const STORED_SECRET = 'stored-client-secret';

/** An API key per page role, so the MCP addresses answer as that user. */
const mcpTokens = { admin: '', user: '' };

/** Sends a page request to core's MCP handlers as the owner of `token`. */
function mcpRequest(token: string, url: string, init: RequestInit = {}) {
  const { pathname } = new URL(url, 'http://localhost');
  const req = new NextRequest(`http://localhost${pathname}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: init.body as string | undefined,
  });
  const id = pathname.split('/')[3];
  if (id) return mcpOne.PATCH(req, { params: Promise.resolve({ id }) });
  return req.method === 'POST' ? mcpList.POST(req) : mcpList.GET(req);
}

test.before(async () => {
  await runMigrations();
  const key = async (
    userId: string,
    role: 'admin' | 'user',
    scopes: string[],
  ) =>
    (
      await createApiKey(
        { name: userId, scopes, rateLimitRpm: 1000 },
        { ...SYSTEM_ADMIN_ACTOR, userId, role },
      )
    ).token;
  mcpTokens.admin = await key('u1', 'admin', ['admin', 'search']);
  mcpTokens.user = await key('u2', 'user', ['search']);
  const other = await key('u3', 'user', ['search']);
  for (const [token, name, scope] of [
    [mcpTokens.admin, 'Shared docs', 'global_optional'],
    [mcpTokens.admin, 'Admin notes', 'user'],
    [mcpTokens.user, 'Viewer notes', 'user'],
    [other, 'Other notes', 'user'],
  ]) {
    const res = await mcpRequest(token, '/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({ name, scope, url: 'http://127.0.0.1:9/mcp' }),
    });
    assert.equal(res.status, 201, await res.clone().text());
  }
});

test.after(async () => {
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const KEY = {
  id: 'k1',
  userId: 'u1',
  name: 'coding-agent',
  keyPrefix: 'af_rsch_live_abc',
  scopes: ['search'],
  rateLimitRpm: 60,
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const LOG = {
  id: 'a1',
  actor: 'root',
  action: 'update',
  summary: 'Changed the thing',
  createdAt: '2026-01-01T00:00:00.000Z',
};

type Call = { url: string; method: string; body?: string };

/** Renders the /settings page for a user of the given role and runs `check` on it. */
async function onSettingsPage(
  role: 'admin' | 'user',
  section: string,
  check: (document: Document, calls: Call[]) => Promise<void>,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: `http://localhost/settings?section=${section}`,
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Event: dom.window.Event,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const calls: Call[] = [];
  const fetchMock = mock.method(
    globalThis,
    'fetch',
    async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ url: input, method, body: init.body as string | undefined });
      const { pathname } = new URL(input, 'http://localhost');
      if (pathname.startsWith('/api/mcp-servers')) {
        return mcpRequest(mcpTokens[role], input, init);
      }
      if (pathname === '/api/admin/auth') {
        const req = new NextRequest(`http://localhost${input}`, {
          method,
          headers: init.headers,
          body: init.body as string | undefined,
        });
        return method === 'POST' ? adminAuth.POST(req) : adminAuth.GET(req);
      }
      const user = { id: 'u1', username: 'u', role };
      const replies: Record<string, unknown> = {
        '/api/settings': {
          values: { preferences: {}, personalization: {}, search: {} },
          fields: [],
          sources: {},
        },
        '/api/providers': {
          providers: [],
          types: [],
        },
        '/api/auth/capabilities': { localEnabled: true },
        '/api/auth/me': {
          authenticated: true,
          openDev: false,
          oidcEnabled: false,
          user,
        },
        '/api/auth/session': {
          authenticated: true,
          user,
          actor: { authMethod: 'local' },
        },
        '/api/auth/local-users': { users: [] },
        '/api/keys': { keys: [KEY], isAdmin: role === 'admin' },
        '/api/admin/audit-logs': { logs: [LOG] },
      };
      return Response.json(replies[pathname] ?? {}, {
        status: pathname in replies ? 200 : 404,
      });
    },
  );
  const { createRoot } = await import('react-dom/client');
  const { default: Page } = await import('../src/app/settings/page');
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => root.render(React.createElement(Page)));
    await settle();
    await check(dom.window.document, calls);
  } finally {
    await act(async () => root.unmount());
    fetchMock.mock.restore();
    dom.window.close();
  }
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const parts = (document: Document) =>
  [
    ...document.querySelectorAll('nav[aria-label="Settings sections"] button'),
  ].map((button) => button.textContent);

const VIEWER_PARTS = [
  'Sign-in',
  'API keys',
  'MCP servers',
  'Preferences',
  'Personalization',
];

test('an admin sees every part', async () => {
  await onSettingsPage('admin', 'auth', async (document) => {
    assert.deepEqual(parts(document), [
      'Sign-in',
      'API keys',
      'MCP servers',
      'Preferences',
      'Personalization',
      'Models',
      'Model Roles',
      'Search',
      'Scraping / Crawl4AI',
      'Infrastructure',
      'Audit log',
    ]);
    assert.match(document.body.textContent!, /Save Authentication Settings/);
  });
});

test('a viewer sees only their own parts and no sign-in settings', async () => {
  await onSettingsPage('user', 'auth', async (document, calls) => {
    assert.deepEqual(parts(document), VIEWER_PARTS);
    assert.doesNotMatch(
      document.body.textContent!,
      /Save Authentication Settings/,
    );
    assert.ok(!calls.some((call) => call.url.startsWith('/api/admin/')));
  });
});

test('API keys reads the present reply', async () => {
  await onSettingsPage('user', 'api-keys', async (document) => {
    assert.match(document.body.textContent!, /coding-agent/);
    assert.match(document.body.textContent!, /af_rsch_live_abc/);
  });
});

test('the audit log reads the present address', async () => {
  await onSettingsPage('admin', 'audit', async (document) => {
    assert.match(document.body.textContent!, /Changed the thing/);
  });
});

test('a saved hidden value stays when the sign-in form is saved', async () => {
  await configManager.updateConfig('auth.oidc', {
    ...getOidcConfig(),
    clientSecret: STORED_SECRET,
  });
  await onSettingsPage('admin', 'auth', async (document, calls) => {
    assert.ok(!document.body.innerHTML.includes(STORED_SECRET));
    const save = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Save Authentication Settings',
    );
    assert.ok(save, 'missing save button');
    await act(async () => save.click());
    await settle();
    const posted = calls.find(
      (call) => call.method === 'POST' && call.url === '/api/admin/auth',
    );
    assert.ok(posted, 'form was not saved');
    assert.equal(getOidcConfig().clientSecret, STORED_SECRET);
  });
});

/** Each listed server with the actions offered on it, sorted by name. */
const mcpRows = (document: Document) =>
  [...document.querySelectorAll('[data-panel="mcp-servers"] li')]
    .map((row) => {
      const actions = [...row.querySelectorAll('button')]
        .map((button) => button.textContent)
        .filter((text) => text === 'Edit' || text === 'Remove');
      return `${row.querySelector('span')!.textContent}: ${actions.join(' ')}`;
    })
    .sort();

test('an admin sees the shared and own MCP servers and can change both', async () => {
  await onSettingsPage('admin', 'mcp-servers', async (document) => {
    assert.deepEqual(mcpRows(document), [
      'Admin notes: Edit Remove',
      'Shared docs: Edit Remove',
    ]);
  });
});

test('a viewer changes only their own MCP servers', async () => {
  await onSettingsPage('user', 'mcp-servers', async (document) => {
    assert.deepEqual(mcpRows(document), [
      'Shared docs: ',
      'Viewer notes: Edit Remove',
    ]);
  });
});

test('a saved MCP change tells the chat to reload its servers', async () => {
  await onSettingsPage('user', 'mcp-servers', async (document) => {
    let told = 0;
    window.addEventListener('af-rsch:mcp-servers-changed', () => told++);
    const row = [...document.querySelectorAll('li')].find((li) =>
      li.textContent!.includes('Viewer notes'),
    )!;
    await act(async () =>
      row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(),
    );
    await settle();
    assert.equal(told, 1);
  });
});
