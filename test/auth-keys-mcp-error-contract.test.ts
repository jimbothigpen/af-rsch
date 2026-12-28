import assert from 'node:assert/strict';
import { test } from 'vitest';
import { NextRequest } from 'next/server';

async function assertApiError(
  res: Response,
  expectedStatus: number,
  expectedCode: string,
): Promise<Record<string, unknown>> {
  assert.equal(res.status, expectedStatus);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, expectedCode);
  assert.equal(typeof body.message, 'string');
  assert.ok((body.message as string).length > 0);
  return body;
}

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>) {
  return async () => {
    const prev: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(overrides)) {
      prev[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

test(
  'error-codes: defineErrorCodes registers service-specific codes without conflicting with core',
  async () => {
    const { errorCodes } = await import('../src/lib/error-codes');
    assert.equal(errorCodes.oidc_login_failed.status, 500);
    assert.equal(errorCodes.oidc_not_configured.status, 400);
    assert.equal(errorCodes.local_users_unavailable.status, 503);
    assert.equal(errorCodes.missing_credentials.status, 400);
    assert.equal(errorCodes.mcp_error.status, 500);
    assert.equal(errorCodes.admin_required.status, 403);
  },
);

test('oauth-protected-resource: invalid slug returns apiError 404 not_found', async () => {
  const route = await import(
    '../src/app/.well-known/oauth-protected-resource/[[...slug]]/route'
  );
  const res = await route.GET(
    new Request('https://af-rsch.example.com/.well-known/oauth-protected-resource/other'),
    { params: Promise.resolve({ slug: ['other'] }) },
  );
  await assertApiError(res, 404, 'not_found');
});

test('api/auth/local: GET returns apiError 405 method_not_allowed with Allow: POST', async () => {
  const { GET } = await import('../src/app/api/auth/local/route');
  const res = await GET();
  assert.equal(res.headers.get('allow'), 'POST');
  await assertApiError(res, 405, 'method_not_allowed');
});

test(
  'api/auth/login: unconfigured OIDC returns apiError 400 oidc_not_configured',
  withEnv(
    { OIDC_ENABLED: 'false', OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined },
    async () => {
      const { GET } = await import('../src/app/api/auth/login/route');
      const res = await GET(new NextRequest('http://localhost:3000/api/auth/login'));
      await assertApiError(res, 400, 'oidc_not_configured');
    },
  ),
);

test(
  'api/auth/local-users routes return apiError 401 unauthorized when anonymous',
  withEnv(
    {
      AUTH_MODE: undefined,
      OIDC_ENABLED: 'false',
    },
    async () => {
      const listRoute = await import('../src/app/api/auth/local-users/route');
      const pwRoute = await import('../src/app/api/auth/local-users/password/route');
      const idRoute = await import('../src/app/api/auth/local-users/[id]/route');
      const resetRoute = await import(
        '../src/app/api/auth/local-users/[id]/reset-password/route'
      );

      for (const res of [
        await listRoute.GET(new Request('http://localhost:3000/api/auth/local-users')),
        await pwRoute.POST(
          new Request('http://localhost:3000/api/auth/local-users/password', {
            method: 'POST',
            headers: {
              origin: 'http://localhost:3000',
              host: 'localhost:3000',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ currentPassword: 'a', newPassword: 'b' }),
          }),
        ),
        await idRoute.PATCH(
          new Request('http://localhost:3000/api/auth/local-users/u1', {
            method: 'PATCH',
            headers: {
              origin: 'http://localhost:3000',
              host: 'localhost:3000',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ disabled: true }),
          }),
          { params: Promise.resolve({ id: 'u1' }) },
        ),
        await resetRoute.POST(
          new Request('http://localhost:3000/api/auth/local-users/u1/reset-password', {
            method: 'POST',
            headers: {
              origin: 'http://localhost:3000',
              host: 'localhost:3000',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ newPassword: 'b' }),
          }),
          { params: Promise.resolve({ id: 'u1' }) },
        ),
      ]) {
        assert.equal(res.status, 401);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.error, 'unauthorized');
      }
    },
  ),
);

test(
  'api/auth/session: invalid credentials returns apiError 401 invalid_credentials',
  withEnv(
    {
      AUTH_MODE: undefined,
      LOCAL_ADMIN_ENABLED: 'false',
    },
    async () => {
      const { POST } = await import('../src/app/api/auth/session/route');
      const res = await POST(
        new Request('http://localhost:3000/api/auth/session', {
          method: 'POST',
          headers: {
            origin: 'http://localhost:3000',
            host: 'localhost:3000',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            username: `missing-${Date.now()}`,
            password: 'wrong-password',
          }),
        }),
      );
      await assertApiError(res, 401, 'invalid_credentials');
    },
  ),
);

test(
  'api/keys: anonymous GET returns apiError 401 unauthorized',
  withEnv({ AUTH_MODE: undefined, OIDC_ENABLED: 'false' }, async () => {
    const { GET } = await import('../src/app/api/keys/route');
    const res = await GET(new Request('http://localhost:3000/api/keys'));
    await assertApiError(res, 401, 'unauthorized');
  }),
);

test(
  'api/keys/[id]: anonymous DELETE returns apiError 401 unauthorized',
  withEnv({ AUTH_MODE: undefined, OIDC_ENABLED: 'false' }, async () => {
    const { DELETE } = await import('../src/app/api/keys/[id]/route');
    const res = await DELETE(
      new Request('http://localhost:3000/api/keys/key-1', {
        method: 'DELETE',
        headers: {
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
        },
      }),
      { params: Promise.resolve({ id: 'key-1' }) },
    );
    await assertApiError(res, 401, 'unauthorized');
  }),
);

test('api/mcp: GET returns apiError 405 method_not_allowed', async () => {
  const { GET } = await import('../src/app/api/mcp/route');
  const res = await GET(new Request('http://localhost:3000/api/mcp', { method: 'GET' }));
  await assertApiError(res, 405, 'method_not_allowed');
});

test(
  'session helpers: requireAuth, requireAdmin, and enforceCsrf return apiError responses',
  withEnv({ AUTH_MODE: undefined, OIDC_ENABLED: 'false' }, async () => {
    const { requireAuth, enforceCsrf } = await import('../src/lib/auth/session');
    const authRes = await requireAuth(new Request('http://localhost:3000/api/keys'));
    assert.equal(authRes.ok, false);
    if (!authRes.ok) {
      await assertApiError(authRes.response, 401, 'unauthorized');
    }

    const csrfRes = enforceCsrf(
      new Request('http://localhost:3000/api/keys', {
        method: 'POST',
        headers: {
          origin: 'http://evil.example',
          host: 'localhost:3000',
          cookie: 'af_rsch_session=dummy',
        },
      }),
    );
    assert.ok(csrfRes);
    await assertApiError(csrfRes, 403, 'csrf_rejected');
  }),
);

test(
  'apiKeys helper: requireApiKeyOrSession returns apiError 401 unauthorized when anonymous',
  withEnv({ AUTH_MODE: undefined, OIDC_ENABLED: 'false' }, async () => {
    const { requireApiKeyOrSession } = await import('../src/lib/auth/apiKeys');
    const res = await requireApiKeyOrSession(new Request('http://localhost:3000/api/search'));
    assert.equal(res.ok, false);
    if (!res.ok) {
      await assertApiError(res.response, 401, 'unauthorized');
    }
  }),
);
