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

import configManager from '../src/lib/config';
import { getOidcConfig } from '../src/lib/auth/config';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import * as adminAuth from '../src/app/api/admin/auth/route';

const STORED_SECRET = 'stored-client-secret';

test.before(async () => {
  await runMigrations();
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
  view?: () => Promise<React.ReactElement>,
) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: `http://localhost/settings?section=${section}`,
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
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
        '/api/config': { values: { preferences: {} }, fields: { preferences: [] } },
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
  const element = view ? await view() : React.createElement(Page);
  try {
    await act(async () => root.render(element));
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
  'Preferences',
  'Personalization',
  'External MCP',
];

test('an admin sees every part', async () => {
  await onSettingsPage('admin', 'auth', async (document) => {
    assert.deepEqual(parts(document), [
      'Sign-in',
      'API keys',
      'Preferences',
      'Personalization',
      'Models',
      'Model Roles',
      'Search',
      'Scraping / Crawl4AI',
      'External MCP',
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

test('the settings dialog shows the same sign-in part', async () => {
  const dialog = async () => {
    Object.assign(globalThis, {
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      getComputedStyle: window.getComputedStyle,
      requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
      cancelAnimationFrame: clearTimeout,
    });
    const { default: SettingsDialogue } =
      await import('../src/components/Settings/SettingsDialogue');
    return React.createElement(SettingsDialogue, {
      isOpen: true,
      setIsOpen: () => {},
    });
  };
  await onSettingsPage(
    'admin',
    'auth',
    async (document) => {
      const button = (name: string) =>
        [...document.querySelectorAll('button')].find(
          (b) => b.textContent === name,
        );
      assert.equal(button('Local Users'), undefined);
      await act(async () => button('Authentication')!.click());
      await settle();
      assert.match(document.body.textContent!, /Save Authentication Settings/);
      assert.match(document.body.textContent!, /Local login enabled/);
    },
    dialog,
  );
});
