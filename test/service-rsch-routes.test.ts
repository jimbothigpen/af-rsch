import assert from 'node:assert/strict';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, test, vi } from 'vitest';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-service-routes-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-service-rsch-routes';
  process.env.PUBLIC_URL = 'http://localhost:3000';
  return { tmpDir };
});

import { createApiKey } from '../src/lib/auth/apiKeys';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

let configWriteToken = '';
let searchReadToken = '';

beforeAll(async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await runMigrations();

  configWriteToken = (
    await createApiKey(
      { name: 'config-write', scopes: ['rsch:config:write'], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    )
  ).token;
  searchReadToken = (
    await createApiKey(
      { name: 'search-read', scopes: ['rsch:search:read'], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    )
  ).token;
});

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function req(url: string, token: string, method = 'GET', body?: unknown) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('rsch:config:write API key is authorized on providers, model roles, shared MCP servers, and settings agent', async () => {
  const providers = await import('../src/app/api/providers/route');
  const modelRoles = await import('../src/app/api/model-roles/route');
  const mcpServers = await import('../src/app/api/mcp-servers/route');
  const agents = await import('../src/app/api/agents/route');
  const assistantReject = await import(
    '../src/app/api/assistant/proposals/[id]/reject/route'
  );

  assert.equal((await providers.GET(req('/api/providers', configWriteToken))).status, 200);
  assert.equal((await modelRoles.GET(req('/api/model-roles', configWriteToken))).status, 200);
  assert.equal(
    (
      await mcpServers.POST(
        req('/api/mcp-servers', configWriteToken, 'POST', {
          name: 'shared-by-config-write',
          url: 'https://mcp.example.com/mcp',
          scope: 'global_optional',
        }),
      )
    ).status,
    201,
  );
  assert.equal((await agents.GET(req('/api/agents', configWriteToken))).status, 200);
  // Not 403: reaches proposal lookup and returns 404 for unknown id.
  assert.equal(
    (
      await assistantReject.POST(
        req('/api/assistant/proposals/missing/reject', configWriteToken, 'POST'),
      )
    ).status,
    404,
  );

  // rsch:search:read is still refused (403) on those admin/config routes.
  assert.equal((await providers.GET(req('/api/providers', searchReadToken))).status, 403);
  assert.equal((await modelRoles.GET(req('/api/model-roles', searchReadToken))).status, 403);
  assert.equal((await agents.GET(req('/api/agents', searchReadToken))).status, 403);
  assert.equal(
    (
      await assistantReject.POST(
        req('/api/assistant/proposals/missing/reject', searchReadToken, 'POST'),
      )
    ).status,
    403,
  );
});
