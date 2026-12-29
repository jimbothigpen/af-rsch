import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, test, vi } from 'vitest';

type ScreenProps = {
  onOidcLogin: () => void;
  onLocalLogin: (credentials: { username: string; password: string }) => Promise<void>;
};
const screen = vi.hoisted(() => ({ props: undefined as unknown }));

vi.mock('@agent-fabric/core/ui', () => ({
  LoginScreen: (props: unknown) => {
    screen.props = props;
    return null;
  },
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The props the login screen gives core's screen. */
async function screenProps(): Promise<ScreenProps> {
  const { default: LoginScreen } = await import('../src/components/Auth/LoginScreen');
  renderToStaticMarkup(React.createElement(LoginScreen));
  return screen.props as ScreenProps;
}

test('the single sign-on button leads to /api/auth/oidc/login', async () => {
  const location = { href: '' };
  const props = await screenProps();
  vi.stubGlobal('window', { location });
  props.onOidcLogin();
  assert.equal(location.href, '/api/auth/oidc/login');
});

test('the password form posts to /api/auth/login', async () => {
  const fetchMock = vi.fn(async () => Response.json({}));
  const props = await screenProps();
  vi.stubGlobal('window', { location: { href: '' } });
  vi.stubGlobal('fetch', fetchMock);
  await props.onLocalLogin({ username: 'a', password: 'b' });
  assert.deepEqual(
    (fetchMock.mock.calls as unknown[][]).map((call) => call[0]),
    ['/api/auth/login'],
  );
});

/** Next answers 404 for an address without a route file. */
test('the old callback and local sign-in addresses have no route', () => {
  for (const address of ['callback', 'local']) {
    const file = path.join(process.cwd(), 'src/app/api/auth', address, 'route.ts');
    assert.equal(fs.existsSync(file), false, `/api/auth/${address}`);
  }
});

test('each sign-in address answers one method set', async () => {
  const login = await import('../src/app/api/auth/login/route');
  const session = await import('../src/app/api/auth/session/route');
  assert.ok('POST' in login && !('GET' in login));
  assert.ok(!('POST' in session));
});

test('a failing sign-out answers 500 without the internal error text', async () => {
  vi.resetModules();
  vi.doMock('@/lib/auth/config', () => ({
    getOidcConfig: () => ({ enabled: true, issuer: 'https://idp.example', clientId: 'id' }),
  }));
  vi.doMock('@/lib/auth/session', () => ({
    enforceCsrf: () => null,
    getOidcHandlers: () => ({
      logout: async () => {
        throw new Error('internal-logout-detail');
      },
    }),
  }));
  try {
    const { POST } = await import('../src/app/api/auth/oidc/logout/route');
    const { NextRequest } = await import('next/server');
    const res = await POST(
      new NextRequest('http://localhost/api/auth/oidc/logout', { method: 'POST' }),
    );
    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type') ?? '', /json/);
    const body = await res.text();
    assert.match(body, /oidc_logout_failed/);
    assert.doesNotMatch(body, /internal-logout-detail/);
  } finally {
    vi.doUnmock('@/lib/auth/config');
    vi.doUnmock('@/lib/auth/session');
    vi.resetModules();
  }
});
