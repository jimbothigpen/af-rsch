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

test(
  'API_KEY_SCOPES and discovery endpoints expose only the 6 canonical rsch rights',
  withEnv(
    { AF_OAUTH_AUTHORIZATION_SERVER: 'https://idp.example.com' },
    async () => {
      const expected = [
        'rsch:search:read',
        'rsch:research:run',
        'rsch:rag:read',
        'rsch:rag:write',
        'rsch:config:write',
        'rsch:admin',
      ];
      const { API_KEY_SCOPES } = await import('../src/lib/auth/apiKeys');
      assert.deepEqual([...API_KEY_SCOPES], expected);

      const { buildRschCapabilities } = await import('../src/lib/capabilities');
      assert.deepEqual(buildRschCapabilities().scopes, expected);

      const oauthRoute = await import(
        '../src/app/.well-known/oauth-protected-resource/[[...slug]]/route'
      );
      const res = await oauthRoute.GET(
        new Request(
          'https://af-rsch.example.com/.well-known/oauth-protected-resource',
        ),
        { params: Promise.resolve({}) },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { scopes_supported?: string[] };
      assert.deepEqual(body.scopes_supported, expected);
    },
  ),
);

test('route groups refuse an API key without the required right (403)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-scope-refusal-'));
  const prev = {
    DATA_DIR: process.env.DATA_DIR,
    DB_BACKEND: process.env.DB_BACKEND,
    REDIS_ENABLED: process.env.REDIS_ENABLED,
    S3_ENABLED: process.env.S3_ENABLED,
  };
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';

  try {
    const { closeDbConnections } = await import('../src/lib/db/client');
    const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');

    resetMigrationsState();
    await closeDbConnections();
    await runMigrations();

    const { token: ragReadToken } = await createApiKey(
      { name: 'rag-read-only', scopes: ['rsch:rag:read'], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    );
    const { token: searchReadToken } = await createApiKey(
      { name: 'search-read-only', scopes: ['rsch:search:read'], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    );

    const bearer = (t: string, method = 'GET', body?: unknown) => ({
      method,
      headers: {
        authorization: `Bearer ${t}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    // 1. Search / WebSearch / Chats / TTS / STT / Jobs stream refuse rsch:rag:read
    const searchRoute = await import('../src/app/api/search/route');
    const webSearchRoute = await import('../src/app/api/web-search/route');
    const chatsRoute = await import('../src/app/api/chats/route');
    const ttsRoute = await import('../src/app/api/tts/route');
    const sttRoute = await import('../src/app/api/stt/route');
    const jobStreamRoute = await import('../src/app/api/jobs/[id]/stream/route');
    for (const res of [
      await searchRoute.POST(new NextRequest('http://localhost:3000/api/search', bearer(ragReadToken, 'POST', { query: 'q' }))),
      await webSearchRoute.GET(new Request('http://localhost:3000/api/web-search?q=test', bearer(ragReadToken))),
      await chatsRoute.GET(new Request('http://localhost:3000/api/chats', bearer(ragReadToken))),
      await ttsRoute.POST(new NextRequest('http://localhost:3000/api/tts', bearer(ragReadToken, 'POST', { text: 'hi' }))),
      await sttRoute.POST(new NextRequest('http://localhost:3000/api/stt', bearer(ragReadToken, 'POST', {}))),
      await jobStreamRoute.GET(new NextRequest('http://localhost:3000/api/jobs/job1/stream', bearer(ragReadToken)), {
        params: Promise.resolve({ id: 'job1' }),
      }),
    ]) {
      assert.equal(res.status, 403);
    }

    // 2. OpenAI routes refuse rsch:search:read
    const modelsRoute = await import('../src/app/api/v1/models/route');
    const chatCompletionsRoute = await import('../src/app/api/v1/chat/completions/route');
    assert.equal(
      (await modelsRoute.GET(new Request('http://localhost:3000/api/v1/models', bearer(searchReadToken)))).status,
      403,
    );
    assert.equal(
      (
        await chatCompletionsRoute.POST(
          new Request('http://localhost:3000/api/v1/chat/completions', bearer(searchReadToken, 'POST', { model: 'm', messages: [] })),
        )
      ).status,
      403,
    );

    // 3. A2A refuses rsch:search:read
    const a2aRoute = await import('../src/app/api/a2a/route');
    assert.equal(
      (
        await a2aRoute.POST(
          new Request('http://localhost:3000/api/a2a', bearer(searchReadToken, 'POST', { jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: 'x' } })),
        )
      ).status,
      403,
    );

    // 4. AG-UI refuses rsch:search:read
    const aguiRoute = await import('../src/app/api/ag-ui/route');
    assert.equal(
      (
        await aguiRoute.POST(
          new Request('http://localhost:3000/api/ag-ui', bearer(searchReadToken, 'POST', { threadId: 't1', runId: 'r1', messages: [] })),
        )
      ).status,
      403,
    );

    // 5. RAG read refuses rsch:search:read
    const ragColsRoute = await import('../src/app/api/rag/collections/route');
    const ragDocsRoute = await import('../src/app/api/rag/documents/route');
    const ragSearchRoute = await import('../src/app/api/rag/search/route');
    for (const res of [
      await ragColsRoute.GET(new Request('http://localhost:3000/api/rag/collections', bearer(searchReadToken))),
      await ragDocsRoute.GET(new Request('http://localhost:3000/api/rag/documents', bearer(searchReadToken))),
      await ragSearchRoute.POST(new Request('http://localhost:3000/api/rag/search', bearer(searchReadToken, 'POST', { query: 'q' }))),
    ]) {
      assert.equal(res.status, 403);
    }

    // 6. RAG write refuses rsch:rag:read
    const ragCrawlRoute = await import('../src/app/api/rag/crawl/route');
    for (const res of [
      await ragColsRoute.POST(new Request('http://localhost:3000/api/rag/collections', bearer(ragReadToken, 'POST', { name: 'c' }))),
      await ragDocsRoute.POST(new Request('http://localhost:3000/api/rag/documents', bearer(ragReadToken, 'POST', { title: 't', markdown: 'm', collectionId: 'c' }))),
      await ragCrawlRoute.POST(new Request('http://localhost:3000/api/rag/crawl', bearer(ragReadToken, 'POST', { url: 'https://example.com', collectionId: 'c' }))),
    ]) {
      assert.equal(res.status, 403);
    }

    // 7. MCP refuses tool call without required right
    const mcpRoute = await import('../src/app/api/mcp/route');
    const mcpRes = await mcpRoute.POST(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${ragReadToken}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'rsch_rag_create_collection', arguments: { name: 'test' } },
        }),
      }),
    );
    const mcpBody = (await mcpRes.json()) as {
      error?: { message?: string };
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    const mcpText =
      mcpBody.error?.message ?? mcpBody.result?.content?.[0]?.text ?? '';
    assert.ok(
      mcpRes.status === 403 || Boolean(mcpBody.error) || Boolean(mcpBody.result?.isError),
      'MCP must refuse tool call without required right',
    );
    assert.match(mcpText, /scope|forbidden|rsch:rag:write/i);

    await closeDbConnections();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
