import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeCursor } from '@agent-fabric/core/db';
import { test } from 'vitest';
import { NextRequest } from 'next/server';

process.env.DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'rsch-906b-'));

const OPEN_DEV = {
  AUTH_MODE: 'open-dev',
  HOSTNAME: '127.0.0.1',
  OIDC_ENABLED: 'false',
};

function jsonPost(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
      host: 'localhost:3000',
    },
    body: JSON.stringify(body),
  });
}

type Page = { items: { id: string; createdAt: string }[]; nextCursor: string | null };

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

test('no "use server" actions remain under src/', () => {
  const src = path.join(process.cwd(), 'src');
  assert.equal(existsSync(path.join(src, 'lib', 'serverActions.ts')), false);
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) =>
      /^\s*['"]use server['"]/m.test(readFileSync(path.join(src, file), 'utf8')),
    );
  assert.deepEqual(offenders, []);
});

test(
  'GET /api/keys pages with core keyset cursors over { createdAt, id }',
  withEnv(OPEN_DEV, async () => {
    const { GET, POST } = await import('../src/app/api/keys/route');
    for (const name of ['page-a', 'page-b', 'page-c']) {
      const res = await POST(jsonPost('http://localhost:3000/api/keys', { name }));
      assert.equal(res.status, 201);
    }
    const list = async (query: string) => {
      const res = await GET(
        new Request(`http://localhost:3000/api/keys?all=true${query}`),
      );
      assert.equal(res.status, 200);
      return (await res.json()) as Page;
    };
    const all = await list('');
    assert.equal(all.nextCursor, null);

    const first = await list('&limit=2');
    assert.ok(first.nextCursor);
    const last = first.items[1];
    assert.deepEqual(decodeCursor(first.nextCursor), {
      createdAt: last.createdAt,
      id: last.id,
    });

    const rest = await list(`&cursor=${first.nextCursor}`);
    assert.deepEqual(
      [...first.items, ...rest.items].map((key) => key.id),
      all.items.map((key) => key.id),
    );

    const bad = await GET(
      new Request('http://localhost:3000/api/keys?cursor=not-a-cursor'),
    );
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: string }).error, 'invalid_cursor');
  }),
);

test(
  'POST /api/keys keeps "name required" for a missing name',
  withEnv(OPEN_DEV, async () => {
    const { POST } = await import('../src/app/api/keys/route');
    const res = await POST(jsonPost('http://localhost:3000/api/keys', {}));
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { message: string }).message, 'name required');
  }),
);

test(
  'GET /api/admin/audit-logs cursor reaches the next page',
  withEnv(OPEN_DEV, async () => {
    const { logAuditEvent, listAuditLogs } = await import('../src/lib/audit/logger');
    for (const n of [1, 2, 3]) {
      logAuditEvent({
        actor: null,
        authMethod: 'local',
        resource: '/api/keys',
        action: 'api_key.create',
        summary: `paging ${n}`,
        outcome: 'success',
      });
    }
    for (let i = 0; i < 100 && (await listAuditLogs(10)).length < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const { GET } = await import('../src/app/api/admin/audit-logs/route');
    const list = async (query: string) => {
      const res = await GET(
        new NextRequest(`http://localhost:3000/api/admin/audit-logs?${query}`),
      );
      assert.equal(res.status, 200);
      return (await res.json()) as Page;
    };
    const first = await list('limit=2');
    assert.ok(first.nextCursor, 'expected a cursor when more entries exist');
    const second = await list(`limit=2&cursor=${first.nextCursor}`);
    assert.ok(second.items.length > 0);
    const seen = new Set(first.items.map((entry) => entry.id));
    assert.ok(second.items.every((entry) => !seen.has(entry.id)));
  }),
);
