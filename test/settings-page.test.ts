import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { NextRequest } from 'next/server';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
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
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { getOidcConfig } from '../src/lib/auth/config';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import * as settingsRoute from '../src/app/api/settings/route';
import * as mcpList from '../src/app/api/mcp-servers/route';
import * as mcpOne from '../src/app/api/mcp-servers/[id]/route';
import * as modelRoles from '../src/app/api/model-roles/route';
import * as providers from '../src/app/api/providers/route';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

afterEach(() => {
  vi.restoreAllMocks();
});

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

beforeAll(async () => {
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
  mcpTokens.admin = await key('u1', 'admin', ['rsch:admin', 'rsch:search:read']);
  mcpTokens.user = await key('u2', 'user', ['rsch:search:read']);
  const other = await key('u3', 'user', ['rsch:search:read']);
  const servers: [token: string, name: string, scope: string][] = [
    [mcpTokens.admin, 'Shared docs', 'global_optional'],
    [mcpTokens.admin, 'Admin notes', 'user'],
    [mcpTokens.user, 'Viewer notes', 'user'],
    [other, 'Other notes', 'user'],
  ];
  for (const [token, name, scope] of servers) {
    const res = await mcpRequest(token, '/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify({ name, scope, url: 'http://127.0.0.1:9/mcp' }),
    });
    assert.equal(res.status, 201, await res.clone().text());
  }
});

afterAll(async () => {
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const KEY = {
  id: 'k1',
  userId: 'u1',
  name: 'coding-agent',
  keyPrefix: 'af_rsch_live_abc',
  scopes: ['rsch:search:read'],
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

/** Renders `load()` in a browser of the given role and runs `check` on it. */
async function onRendered(
  role: 'admin' | 'user',
  url: string,
  load: () => Promise<React.ReactElement>,
  check: (document: Document, calls: Call[]) => Promise<void>,
  overrides: Record<string, unknown> = {},
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url,
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Event: dom.window.Event,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const calls: Call[] = [];
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ url: input, method, body: init.body as string | undefined });
      const { pathname } = new URL(input, 'http://localhost');
      if (pathname in overrides) return Response.json(overrides[pathname]);
      if (pathname === '/api/providers' || pathname === '/api/model-roles') {
        const req = new NextRequest(`http://localhost${pathname}`, {
          method,
          headers: { authorization: `Bearer ${mcpTokens[role]}` },
        });
        return pathname === '/api/providers'
          ? providers.GET(req)
          : modelRoles.GET(req);
      }
      if (pathname.startsWith('/api/mcp-servers')) {
        return mcpRequest(mcpTokens[role], input, init);
      }
      if (pathname === '/api/settings' && url.includes('section=auth')) {
        const req = new NextRequest(`http://localhost:3000${pathname}`, {
          method,
          headers: {
            authorization: `Bearer ${mcpTokens[role]}`,
            'content-type': 'application/json',
          },
          body: init.body as string | undefined,
        });
        return method === 'PATCH' ? settingsRoute.PATCH(req) : settingsRoute.GET(req);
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
        '/api/user/preferences': { preferences: {} },
        '/api/infra-settings': {
          config: { redis: { keyPrefix: 'rsch:' } },
          locked: false,
        },
        '/api/keys': { items: [KEY], nextCursor: null },
        '/api/audit': { items: [LOG], nextCursor: null },
      };
      return Response.json(replies[pathname] ?? {}, {
        status: pathname in replies ? 200 : 404,
      });
    }) as never);
  const { createRoot } = await import('react-dom/client');
  const element = await load();
  const root = createRoot(dom.window.document.getElementById('root')!);
  try {
    await act(async () => root.render(element));
    await settle();
    await check(dom.window.document, calls);
  } finally {
    await act(async () => root.unmount());
    fetchMock.mockRestore();
    dom.window.close();
  }
}

/** Renders the /settings page for a user of the given role and runs `check` on it. */
const onSettingsPage = (
  role: 'admin' | 'user',
  section: string,
  check: (document: Document, calls: Call[]) => Promise<void>,
) =>
  onRendered(
    role,
    `http://localhost/settings?section=${section}`,
    async () => {
      const { default: Page } = await import('../src/app/settings/page');
      return React.createElement(Page);
    },
    check,
  );

/** Renders the setup steps after the welcome screen, as the first admin. */
const onSetup = (
  check: (document: Document, calls: Call[]) => Promise<void>,
  overrides?: Record<string, unknown>,
) =>
  onRendered(
    'admin',
    'http://localhost/',
    async () => {
      const { default: SetupConfig } =
        await import('../src/components/Setup/SetupConfig');
      const Steps = () => {
        const [setupState, setSetupState] = React.useState(2);
        return React.createElement(SetupConfig, {
          configSections: { modelProviders: [] } as unknown as React.ComponentProps<typeof SetupConfig>['configSections'],
          setupState,
          setSetupState,
        });
      };
      return React.createElement(Steps);
    },
    check,
    overrides,
  );

const providersPanel = (document: Document) =>
  [...document.querySelectorAll('h2')].find(
    (heading) => heading.textContent === 'Model providers',
  ) ?? null;
const modelRolesPanel = (document: Document) =>
  document.querySelector('[data-component="model-roles-panel"]');
const button = (document: Document, text: string) =>
  [...document.querySelectorAll('button')].find(
    (item) => item.textContent === text,
  );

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
  'Preferences',
  'API keys',
  'MCP servers',
  'Chat',
  'Client setup',
];

test('an admin sees every part', async () => {
  await onSettingsPage('admin', 'auth', async (document) => {
    assert.deepEqual(parts(document), [
      'General',
      'Sign-in',
      'Preferences',
      'API keys',
      'Providers',
      'Models',
      'Agents',
      'MCP servers',
      'Infrastructure',
      'Chat',
      'Search',
      'Scraping / Crawl4AI',
      'Client setup',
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

test("an admin sees core's providers and model roles panels", async () => {
  await onSettingsPage('admin', 'providers', async (document) => {
    assert.ok(providersPanel(document), 'missing providers panel');
    assert.ok(button(document, 'Add provider'));
  });
  await onSettingsPage('admin', 'models', async (document) => {
    assert.ok(modelRolesPanel(document), 'missing model roles panel');
  });
});

test('a viewer sees neither providers nor model roles', async () => {
  for (const section of ['providers', 'models']) {
    await onSettingsPage('user', section, async (document, calls) => {
      assert.equal(providersPanel(document), null);
      assert.equal(modelRolesPanel(document), null);
      assert.ok(!calls.some((call) => /providers|model-roles/.test(call.url)));
    });
  }
});

test('setup stays on the providers panel while there is no chat model', async () => {
  await onSetup(async (document) => {
    assert.ok(providersPanel(document), 'missing providers panel');
    assert.equal(button(document, 'Next')!.disabled, true);
  });
});

test('setup offers Skip and a Settings link when there is no chat model, and Skip marks setup complete', async () => {
  await onSetup(async (document, calls) => {
    const settingsLink = document.querySelector<HTMLAnchorElement>('a[href="/settings"]');
    assert.ok(settingsLink, 'missing Settings link');
    const skip = button(document, 'Skip');
    assert.ok(skip, 'missing Skip button');
    assert.equal(skip.disabled, false);
    await act(async () => skip.click());
    await settle();
    const patched = calls.find(
      (call) => call.method === 'PATCH' && call.url === '/api/settings',
    );
    assert.ok(patched, 'setupComplete was not patched');
    assert.deepEqual(JSON.parse(patched.body!), {
      setupComplete: { value: true },
    });
  });
});

test('setup Settings link marks setup complete when clicked', async () => {
  await onSetup(async (document, calls) => {
    const settingsLink = document.querySelector<HTMLAnchorElement>('a[href="/settings"]');
    assert.ok(settingsLink, 'missing Settings link');
    await act(async () => settingsLink.click());
    await settle();
    const patched = calls.find(
      (call) => call.method === 'PATCH' && call.url === '/api/settings',
    );
    assert.ok(patched, 'setupComplete was not patched');
    assert.deepEqual(JSON.parse(patched.body!), {
      setupComplete: { value: true },
    });
  });
});

test('setup goes from the providers panel to the model roles panel', async () => {
  const provider = {
    id: 'p1',
    name: 'Local',
    type: 'openai',
    config: {},
    chatModels: [{ key: 'm', name: 'M' }],
    embeddingModels: [],
  };
  await onSetup(
    async (document) => {
      assert.ok(providersPanel(document), 'missing providers panel');
      assert.equal(button(document, 'Skip'), undefined);
      assert.equal(document.querySelector('a[href="/settings"]'), null);
      const next = button(document, 'Next')!;
      assert.equal(next.disabled, false);
      await act(async () => next.click());
      await settle();
      assert.ok(modelRolesPanel(document), 'missing model roles panel');
      assert.equal(button(document, 'Finish')!.disabled, false);
    },
    { '/api/providers': { providers: [provider], types: [] } },
  );
});

test('the replaced provider and model role sections are gone', () => {
  const src = path.join(__dirname, '../src');
  for (const gone of ['Models', 'ModelRoles.tsx']) {
    assert.ok(
      !fs.existsSync(path.join(src, 'components/Settings/Sections', gone)),
      `${gone} still exists`,
    );
  }
  const importers = fs
    .readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) =>
      /(from|import\()\s*['"][^'"]*(Sections\/Models?|Sections\/ModelRoles|\.\/ModelRoles|Models\/(Section|ModelSelect|AddProviderDialog|ModelProvider))(['"/])/.test(
        fs.readFileSync(path.join(src, file), 'utf8'),
      ),
    );
  assert.deepEqual(importers, []);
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
      (call) => call.method === 'PATCH' && call.url === '/api/settings',
    );
    assert.ok(posted, 'form was not saved');
    // Only what was saved is sent: no environment value or default is stored.
    assert.deepEqual(JSON.parse(posted.body!), {
      auth: { oidc: { clientSecret: '********' } },
    });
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

test("preferences and infrastructure are core's panels", async () => {
  await onSettingsPage('admin', 'preferences', async (document, calls) => {
    assert.ok(button(document, 'Save preferences'));
    assert.ok(calls.some((call) => call.url === '/api/user/preferences'));
  });
  await onSettingsPage('admin', 'infrastructure', async (document, calls) => {
    assert.ok(document.querySelector('[name="redis.keyPrefix"]'));
    assert.ok(calls.some((call) => call.url === '/api/infra-settings'));
  });
});

test('the chat section keeps only the media search switch', async () => {
  await onSettingsPage('user', 'chat', async (document) => {
    const text = document.body.textContent!;
    assert.match(text, /Auto video & image search/);
    assert.doesNotMatch(text, /Theme|Measurement Units|System Instructions/);
  });
});

test('saved preferences reach the values the chat reads', async () => {
  const saved = { instructions: 'be brief', measurementUnits: 'metric' };
  await onRendered(
    'user',
    'http://localhost/settings?section=preferences',
    async () => {
      const { default: Page } = await import('../src/app/settings/page');
      return React.createElement(Page);
    },
    async () => {
      assert.equal(localStorage.getItem('systemInstructions'), 'be brief');
      assert.equal(localStorage.getItem('measurementUnits'), 'metric');
    },
    { '/api/user/preferences': { preferences: saved } },
  );
});

test('the API key panel offers search, inactive keys and further pages', async () => {
  await onSettingsPage('admin', 'api-keys', async (document) => {
    assert.ok(document.querySelector('input[type="search"]'), 'missing search field');
    assert.match(document.body.textContent!, /Show revoked and expired/);
  });
});
