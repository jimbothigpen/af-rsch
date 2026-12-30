import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, vi } from 'vitest';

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
