import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { coreErrorSchema, zodToOpenApi } from '@agent-fabric/core/ops';
import ts from 'typescript';
import { GET } from '../src/app/api/openapi.json/route';
import { openapiDocument } from '../src/lib/openapi';

const APP_DIR = path.join(process.cwd(), 'src', 'app');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const ERROR_REF = { $ref: '#/components/schemas/ErrorResponse' };

/** HTTP methods a route file exports, read from its syntax tree. */
function exportedMethods(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const names: string[] = [];
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        names.push(...statement.exportClause.elements.map((e) => e.name.text));
      }
      continue;
    }
    if (!ts.canHaveModifiers(statement)) continue;
    if (!ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) names.push(statement.name.text);
    if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) names.push(d.name.getText(source));
    }
  }
  return [...new Set(names.filter((n) => METHODS.includes(n)))];
}

/** `METHOD /path` for every route file; an optional catch-all is listed at its base. */
function fileOperations(): string[] {
  return readdirSync(APP_DIR, { recursive: true, encoding: 'utf8' })
    .filter((file) => path.basename(file) === 'route.ts')
    // The catch-all for unknown addresses is not an operation.
    .filter((file) => !file.includes('[...notFound]'))
    .flatMap((file) => {
      const url = `/${path.dirname(file).split(path.sep).join('/')}`
        .replace(/\/\[\[\.\.\.[^\]]+\]\]/g, '')
        .replace(/\[([^\]]+)\]/g, '{$1}');
      return exportedMethods(path.join(APP_DIR, file)).map((m) => `${m} ${url}`);
    });
}

function documentOperations() {
  return Object.entries(openapiDocument().paths).flatMap(([url, item]) =>
    Object.entries(item as Record<string, { operationId?: string; security?: unknown; responses: Record<string, { content?: Record<string, { schema?: { $ref?: string } }> }> }>).map(([method, operation]) => ({
      key: `${method.toUpperCase()} ${url}`,
      operation,
    })),
  );
}

test('every route file has an entry with its methods, and every entry has a file', () => {
  const files = fileOperations();
  const entries = documentOperations().map((o) => o.key);
  assert.deepEqual(
    {
      undocumented: files.filter((key) => !entries.includes(key)).sort(),
      withoutFile: entries.filter((key) => !files.includes(key)).sort(),
    },
    { undocumented: [], withoutFile: [] },
  );
});

test("error replies refer to core's error schema in components.schemas", () => {
  assert.deepEqual(
    (openapiDocument().components as { schemas: Record<string, unknown> }).schemas.ErrorResponse,
    zodToOpenApi(coreErrorSchema),
  );
  const wrong: string[] = [];
  for (const { key, operation } of documentOperations()) {
    for (const [status, response] of Object.entries(operation.responses)) {
      // The readiness 503 carries the readiness report, not an error.
      if (Number(status) < 400 || (key === 'GET /api/ready' && status === '503')) continue;
      const schema = response.content?.['application/json']?.schema;
      if (schema && schema.$ref !== ERROR_REF.$ref) wrong.push(`${key} ${status}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("core's routes come from core, and replies that differ are the service's own", () => {
  const byKey = new Map(documentOperations().map((o) => [o.key, o.operation]));
  assert.equal(byKey.get('GET /api/health')?.operationId, 'getHealth');
  assert.equal(byKey.get('GET /api/auth/capabilities')?.operationId, 'getAuthCapabilities');
  assert.equal(byKey.get('PATCH /api/auth/local-users/{id}')?.operationId, 'updateLocalUser');
  assert.equal(byKey.get('POST /api/auth/login')?.operationId, 'loginLocal');
  assert.equal(byKey.get('GET /api/auth/oidc/callback')?.operationId, 'oidcCallback');
  // Core's API key replies are not what this service answers.
  assert.equal(byKey.get('GET /api/keys')?.operationId, undefined);
});

test('security names only what the route accepts', () => {
  const byKey = new Map(documentOperations().map((o) => [o.key, o.operation]));
  // requireAuth/requireAdmin read the session cookie only.
  for (const key of ['POST /api/chat-messages', 'GET /api/jobs/{id}', 'GET /api/keys']) {
    assert.deepEqual(byKey.get(key)?.security, [{ cookieAuth: [] }], key);
  }
  assert.deepEqual(byKey.get('GET /api/settings')?.security, [
    { bearerAuth: [] },
    { cookieAuth: [] },
  ]);
  assert.deepEqual(byKey.get('POST /api/crawls')?.security, [
    { cookieAuth: [] },
    { bearerAuth: ['rsch:rag:write', 'rsch:search:read'] },
  ]);
});

test('GET /api/openapi.json serves the same document', async () => {
  const served: { paths: Record<string, { post: { responses: Record<string, { content: Record<string, { schema: unknown }> }> } }> } = await GET().json();
  assert.deepEqual(served, JSON.parse(JSON.stringify(openapiDocument())));
  const logout = served.paths['/api/auth/logout']!.post.responses;
  assert.deepEqual(logout['503']?.content['application/json']!.schema, ERROR_REF);
});
