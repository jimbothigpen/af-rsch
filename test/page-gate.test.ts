import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeOidcProvider } from '@agent-fabric/core/testing';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { afterAll, afterEach, test, vi } from 'vitest';
import { mockSafeFetchTransport } from './mockSafeFetch';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-page-gate-'));
process.env.DATA_DIR = dataDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const read = (file: string) => fs.readFileSync(file, 'utf8');

/** Every protected page renders inside PageGate; `/login` is the public sign-in route. */
const loginPage = path.join('src/app', 'login', 'page.tsx');
const pages = (fs.readdirSync('src/app', { recursive: true }) as string[])
  .filter((file) => path.basename(file) === 'page.tsx')
  .map((file) => path.join('src/app', file))
  .filter((file) => file !== loginPage);

/** The root JSX tag of each `return` in the default export, or why it has none. */
function returnedRoots(file: string): string[] {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const page = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) &&
      !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
  );
  if (!page?.body) return ['no default export function'];
  const roots: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) {
      let value = node.expression;
      while (value && ts.isParenthesizedExpression(value)) value = value.expression;
      roots.push(value && ts.isJsxElement(value) ? value.openingElement.tagName.getText() : 'not gated');
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(page.body, visit);
  return roots;
}

test('every page.tsx renders inside PageGate', () => {
  assert.ok(pages.length >= 8, `found ${pages.length} pages`);
  for (const file of pages) {
    assert.match(read(file), /import PageGate from '@\/components\/Auth\/PageGate';/, file);
    const roots = returnedRoots(file);
    assert.ok(roots.length > 0 && roots.every((tag) => tag === 'PageGate'), `${file}: ${roots}`);
  }
});

test('the layout tells PageGate whether this is open-dev', () => {
  assert.match(read('src/app/layout.tsx'), /<OpenDevProvider openDev=\{auth\.openDev\}>/);
});

test('PageGate renders its children in open-dev, and waits for AuthGate otherwise', async () => {
  const { default: PageGate, OpenDevProvider } = await import('../src/components/Auth/PageGate');
  const page = React.createElement('p', null, 'protected content');
  const gated = React.createElement(PageGate, null, page);
  const inMode = (openDev: boolean) =>
    renderToStaticMarkup(React.createElement(
        OpenDevProvider as React.FC<{ openDev: boolean; children?: React.ReactNode }>,
        { openDev },
        gated,
      ));
  assert.equal(inMode(true), '<p>protected content</p>');
  for (const html of [inMode(false), renderToStaticMarkup(gated)]) {
    assert.doesNotMatch(html, /protected content/);
    assert.match(html, /Checking session/);
  }
});

test('AuthGate lets a single sign-on session of this service through', async () => {
  const provider = fakeOidcProvider({
    redirectUri: 'http://localhost/api/auth/oidc/callback',
    userInfo: { sub: 'gate-user', name: 'Gate User', email: 'gate@example.com' },
    claims: { sub: 'gate-user' },
  });
  vi.stubEnv('OIDC_ENABLED', 'true');
  vi.stubEnv('OIDC_ISSUER', provider.issuer);
  vi.stubEnv('OIDC_CLIENT_ID', provider.clientId);
  vi.stubEnv('OIDC_CLIENT_SECRET', provider.clientSecret ?? '');
  vi.stubEnv('OIDC_DEFAULT_ROLE', 'user');
  vi.stubEnv('APP_URL', 'http://localhost');
  // The service reaches its provider through core's safeFetch, not global fetch.
  mockSafeFetchTransport((req) =>
    provider.fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' ? undefined : req.body,
    }),
  );

  const { NextRequest } = await import('next/server');
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const login = await import('../src/app/api/auth/oidc/login/route');
  const callback = await import('../src/app/api/auth/oidc/callback/route');
  const session = await import('../src/app/api/auth/session/route');
  const cookiesOf = (res: Response) =>
    res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const started = await login.GET(new NextRequest('http://localhost/api/auth/oidc/login'));
  assert.equal(started.status, 302, `${started.status} ${await started.clone().text()}`);
  const authorize = new URL(started.headers.get('location') ?? '');
  const code = provider.issueCode({
    nonce: authorize.searchParams.get('nonce') ?? undefined,
    codeChallenge: authorize.searchParams.get('code_challenge') ?? '',
  });
  const state = authorize.searchParams.get('state') ?? '';
  const finished = await callback.GET(
    new NextRequest(`http://localhost/api/auth/oidc/callback?code=${code}&state=${state}`, {
      headers: { cookie: cookiesOf(started) },
    }),
  );
  const res = await session.GET(
    new Request('http://localhost/api/auth/session', { headers: { cookie: cookiesOf(finished) } }),
  );
  const body = await res.json();
  assert.equal(body.authenticated, true, JSON.stringify(body));

  const { default: PageGate } = await import('../src/components/Auth/PageGate');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/library' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(url === '/api/auth/session' ? body : {}),
  );
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(PageGate, null, 'protected content'));
  });
  await vi.waitFor(() => assert.equal(container.textContent, 'protected content'));
  await act(async () => root.unmount());
});

test('the share target keeps its destination inside the gate', async () => {
  const { default: SharePage } = await import('../src/app/share/page');
  const destination = async (params: { title?: string; text?: string; url?: string }) => {
    const gate = (await SharePage({ searchParams: Promise.resolve(params) })) as React.ReactElement<{
      children: React.ReactElement<{ to: string }>;
    }>;
    return gate.props.children.props.to;
  };
  assert.equal(await destination({}), '/');
  assert.equal(await destination({ text: 'ocean heat' }), '/?q=ocean%20heat');
  assert.equal(
    await destination({ url: 'https://example.com/a' }),
    `/?q=${encodeURIComponent('Analyze and summarize this link: https://example.com/a')}`,
  );
});

test('Preferences takes its theme from core ui-theme', () => {
  const source = read('src/components/Settings/Sections/Preferences.tsx');
  assert.match(source, /useTheme,?\s*\n?\} from '@agent-fabric\/core\/ui';/);
  assert.doesNotMatch(source, /next-themes/);
});

test("ChartBlock's title icon is core's graph nav icon", async () => {
  const { getNavIconBody } = await import('@agent-fabric/core/icons');
  const { default: ChartBlock } = await import('../src/components/GenerativeUI/ChartBlock');
  const html = renderToStaticMarkup(
    React.createElement(ChartBlock, {
      data: { title: 'Heat', series: [{ name: 's', points: [{ label: 'a', value: 1 }] }] },
    } as React.ComponentProps<typeof ChartBlock>),
  );
  assert.ok(html.includes(getNavIconBody('graph')), 'graph icon body');
  assert.doesNotMatch(html, /lucide/);
});
