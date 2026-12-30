import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { afterEach, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  oidcEnabled: true,
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => state.searchParams,
}));
vi.mock('@/lib/auth/config', () => ({
  getOidcConfig: () => ({ enabled: state.oidcEnabled }),
}));

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  state.oidcEnabled = true;
  vi.unstubAllGlobals();
});

/** Renders the /login page with core's real sign-in components in a DOM. */
async function renderLogin(search = '') {
  state.searchParams = new URLSearchParams(search);
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: `http://localhost/login?${search}`,
  });
  const assigned: string[] = [];
  const location = {
    search: dom.window.location.search,
    assign: (url: string) => void assigned.push(url),
  };
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal(
    'window',
    new Proxy(dom.window, {
      get: (target, key) => (key === 'location' ? location : Reflect.get(target, key)),
    }),
  );
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const { createRoot } = await import('react-dom/client');
  const { default: Page } = await import('../src/app/login/page');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => root.render(React.createElement(Page)));
  cleanup = async () => {
    await act(async () => root.unmount());
    dom.window.close();
  };

  const button = (text: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent === text);
  const click = (text: string) => act(async () => button(text)!.click());
  const submit = () =>
    act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
  return { container, assigned, fetchMock, button, click, submit };
}

test('the page takes its sign-in methods from the server, without asking the browser to', async () => {
  const page = await renderLogin();
  assert.ok(page.button('Sign in with SSO'));
  assert.ok(page.button('Local admin sign in'));
  assert.equal(page.fetchMock.mock.calls.length, 0);
});

test('without OIDC only the local form is offered', async () => {
  state.oidcEnabled = false;
  const page = await renderLogin();
  assert.equal(page.button('Sign in with SSO'), undefined);
  assert.ok(page.container.querySelector('input[type="password"]'));
});

test('local sign-in posts to /api/auth/login and returns to a same-origin return_to', async () => {
  const page = await renderLogin('return_to=%2Fresearch%3Fq%3D1');
  await page.click('Local admin sign in');
  await page.submit();
  assert.deepEqual(
    page.fetchMock.mock.calls.map((call) => call[0]),
    ['/api/auth/login'],
  );
  assert.deepEqual(page.assigned, ['/research?q=1']);
});

test('OIDC sign-in forwards a same-origin return_to to /api/auth/oidc/login', async () => {
  const page = await renderLogin('return_to=%2Fresearch%3Fq%3D1');
  await page.click('Sign in with SSO');
  assert.deepEqual(page.assigned, ['/api/auth/oidc/login?return_to=%2Fresearch%3Fq%3D1']);
});

for (const unsafe of [
  'https://evil.example/x',
  '//evil.example/x',
  '/\\evil.example/x',
  '/%2f/evil.example',
]) {
  test(`local and OIDC sign-in replace an unsafe return_to (${unsafe}) with /`, async () => {
    const page = await renderLogin(`return_to=${encodeURIComponent(unsafe)}`);
    await page.click('Sign in with SSO');
    await page.click('Local admin sign in');
    await page.submit();
    assert.deepEqual(page.assigned, ['/api/auth/oidc/login?return_to=%2F', '/']);
  });
}

for (const [code, message] of [
  ['group_not_allowed', 'Your account is not in an allowed group for this service.'],
  ['no_role', 'Your account does not have an assigned role for this service.'],
  ['invalid_state', 'Your sign-in session expired or was invalid. Please try again.'],
  ['callback_failed', 'Sign-in failed. Please try again.'],
]) {
  test(`authError=${code} shows core's message`, async () => {
    const page = await renderLogin(`authError=${code}`);
    assert.ok(page.container.textContent!.includes(message!));
  });
}
