import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';

const root = path.resolve(__dirname, '..');

test('af-verify.json does not claim noPlace for route-table', () => {
  const verify = JSON.parse(
    fs.readFileSync(path.join(root, 'af-verify.json'), 'utf8'),
  ) as { alignment?: { noPlace?: Record<string, string> } };
  assert.equal(verify.alignment?.noPlace?.['route-table'], undefined);
});

test('apiRouteTable uses core createRouteTable/defineRoute and routes requests', async () => {
  const mod = await import('../src/lib/routeTable');
  assert.equal(typeof mod.apiRouteTable.handle, 'function');
  assert.ok(Array.isArray(mod.apiRouteTable.openApiRoutes));
  assert.ok(mod.apiRouteTable.openApiRoutes.length >= 8);

  const notFound = await mod.apiRouteTable.handle(
    new Request('http://localhost/api/does-not-exist', { method: 'GET' }),
  );
  assert.equal(notFound.status, 404);

  const methodNotAllowed = await mod.apiRouteTable.handle(
    new Request('http://localhost/api/scraping-settings', { method: 'DELETE' }),
  );
  assert.equal(methodNotAllowed.status, 405);
  assert.ok(methodNotAllowed.headers.get('allow')?.includes('GET'));
  assert.ok(methodNotAllowed.headers.get('allow')?.includes('POST'));
});

test('route.ts handlers delegate to apiRouteTable and preserve 401 when unauthenticated', async () => {
  const prevAuthMode = process.env.AUTH_MODE;
  process.env.AUTH_MODE = 'local';
  try {
    const scraping = await import('../src/app/api/scraping-settings/route');
    const scrapingRes = await scraping.GET(
      new Request('http://localhost/api/scraping-settings'),
    );
    assert.equal(scrapingRes.status, 401);

    const android = await import('../src/app/api/downloads/android/route');
    const androidRes = await android.GET(
      new Request('http://localhost/api/downloads/android'),
    );
    assert.equal(androidRes.status, 401);

    const keys = await import('../src/app/api/keys/route');
    const keysRes = await keys.GET(new Request('http://localhost/api/keys'));
    assert.equal(keysRes.status, 401);

    const keyById = await import('../src/app/api/keys/[id]/route');
    const keyDelRes = await keyById.DELETE(
      new Request('http://localhost/api/keys/k1', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'k1' }) },
    );
    assert.equal(keyDelRes.status, 401);
  } finally {
    if (prevAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = prevAuthMode;
  }
});

test('openapiDocument includes routes from apiRouteTable', async () => {
  const { apiRouteTable } = await import('../src/lib/routeTable');
  const { openapiDocument } = await import('../src/lib/openapi');
  const doc = openapiDocument();
  for (const r of apiRouteTable.openApiRoutes) {
    const pathItem = doc.paths[r.path] as Record<string, unknown> | undefined;
    assert.ok(pathItem?.[r.method], `missing ${r.method.toUpperCase()} ${r.path} in OpenAPI`);
  }
});
