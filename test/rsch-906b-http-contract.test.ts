import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { NextRequest } from 'next/server';

function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
) {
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
  'GET /api/keys returns { items, nextCursor } via core pagination',
  withEnv({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1', OIDC_ENABLED: 'false' }, async () => {
    const { GET } = await import('../src/app/api/keys/route');
    const res = await GET(new Request('http://localhost:3000/api/keys?limit=1'));
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(body.items), 'expected items array');
    assert.ok('nextCursor' in body, 'expected nextCursor field');
  }),
);

test(
  'GET /api/keys returns 400 invalid_limit on invalid limit query param',
  withEnv({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1', OIDC_ENABLED: 'false' }, async () => {
    const { GET } = await import('../src/app/api/keys/route');
    const res = await GET(
      new Request('http://localhost:3000/api/keys?limit=notanumber'),
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, 'invalid_limit');
  }),
);

test(
  'POST /api/keys returns 400 on wrongly typed body (not 500)',
  withEnv({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1', OIDC_ENABLED: 'false' }, async () => {
    const { POST } = await import('../src/app/api/keys/route');
    const res = await POST(
      new Request('http://localhost:3000/api/keys', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
        },
        body: JSON.stringify({ name: 12345, scopes: 'rsch:admin' }),
      }),
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, 'invalid_request');
  }),
);

test(
  'GET /api/audit returns { items, nextCursor } when authorized and PUT returns 405',
  withEnv({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1', OIDC_ENABLED: 'false' }, async () => {
    const auditRoute = await import('../src/app/api/audit/route');
    const getRes = await auditRoute.GET(
      new Request('http://localhost:3000/api/audit?limit=5'),
    );
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(body.items), 'expected items array');
    assert.ok('nextCursor' in body, 'expected nextCursor field');

    const putRes = await auditRoute.PUT(
      new Request('http://localhost:3000/api/audit', { method: 'PUT' }),
    );
    assert.equal(putRes.status, 405);
    const putBody = (await putRes.json()) as Record<string, unknown>;
    assert.equal(putBody.error, 'method_not_allowed');
  }),
);

test(
  'GET /api/admin/audit-logs returns { items, nextCursor } alongside logs',
  withEnv({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1', OIDC_ENABLED: 'false' }, async () => {
    const { GET } = await import('../src/app/api/admin/audit-logs/route');
    const res = await GET(
      new NextRequest('http://localhost:3000/api/admin/audit-logs?limit=5'),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(body.items), 'expected items array');
    assert.ok(Array.isArray(body.logs), 'expected logs array');
    assert.ok('nextCursor' in body, 'expected nextCursor field');
  }),
);

test('unknown /api/* GET and POST return 404 { error: "not_found" }', async () => {
  const notFoundRoute = await import('../src/app/api/[...notFound]/route');
  for (const method of ['GET', 'POST'] as const) {
    const res = await notFoundRoute[method](
      new Request('http://localhost:3000/api/does-not-exist', { method }),
    );
    assert.equal(res.status, 404);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, 'not_found');
  }
});

test('src/lib/serverActions.ts has no "use server" directive', () => {
  const content = readFileSync(
    path.join(process.cwd(), 'src', 'lib', 'serverActions.ts'),
    'utf8',
  );
  assert.equal(content.includes('use server'), false);
});
