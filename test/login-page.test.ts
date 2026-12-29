import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, test, vi } from 'vitest';

type ScreenProps = {
  onOidcLogin: (returnTo?: string) => void;
  onLocalLogin: (credentials: {
    username: string;
    password: string;
    returnTo?: string;
  }) => Promise<void>;
};

const state = vi.hoisted(() => ({
  props: undefined as unknown,
  searchParams: new URLSearchParams(),
}));

vi.mock('@agent-fabric/core/ui', () => ({
  LoginScreen: (props: unknown) => {
    state.props = props;
    return React.createElement('div', { 'data-testid': 'core-login-screen' });
  },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => state.searchParams,
}));

afterEach(() => {
  state.searchParams = new URLSearchParams();
  vi.unstubAllGlobals();
});

async function renderLoginScreen(search = ''): Promise<ScreenProps> {
  state.searchParams = new URLSearchParams(search);
  const { default: LoginScreen } = await import('../src/components/Auth/LoginScreen');
  renderToStaticMarkup(React.createElement(LoginScreen));
  return state.props as ScreenProps;
}

test('/login page renders LoginScreen', async () => {
  const mod = await import('../src/app/login/page');
  const html = renderToStaticMarkup(React.createElement(mod.default));
  assert.match(html, /data-testid="core-login-screen"/);
});

test('local sign-in redirects to a valid same-origin return_to', async () => {
  const location = { href: '' };
  const props = await renderLoginScreen('return_to=%2Fresearch%3Fq%3D1');
  vi.stubGlobal('window', { location });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));

  await props.onLocalLogin({ username: 'a', password: 'b' });
  assert.equal(location.href, '/research?q=1');
});

test('OIDC sign-in forwards a valid same-origin return_to', async () => {
  const location = { href: '' };
  const props = await renderLoginScreen('return_to=%2Fresearch%3Fq%3D1');
  vi.stubGlobal('window', { location });

  props.onOidcLogin();
  assert.equal(location.href, '/api/auth/oidc/login?return_to=%2Fresearch%3Fq%3D1');
});

for (const unsafe of [
  'https://evil.example/x',
  '//evil.example/x',
  '/\\evil.example/x',
  '/%2f/evil.example',
]) {
  test(`local sign-in rejects unsafe return_to (${unsafe}) and falls back to /`, async () => {
    const location = { href: '' };
    const props = await renderLoginScreen(`return_to=${encodeURIComponent(unsafe)}`);
    vi.stubGlobal('window', { location });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));

    await props.onLocalLogin({ username: 'a', password: 'b', returnTo: unsafe });
    assert.equal(location.href, '/');
  });

  test(`OIDC sign-in rejects unsafe return_to (${unsafe}) and falls back to /api/auth/oidc/login`, async () => {
    const location = { href: '' };
    const props = await renderLoginScreen(`return_to=${encodeURIComponent(unsafe)}`);
    vi.stubGlobal('window', { location });

    props.onOidcLogin(unsafe);
    assert.equal(location.href, '/api/auth/oidc/login');
  });
}
