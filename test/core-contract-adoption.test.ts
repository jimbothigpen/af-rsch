import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogue } from '@agent-fabric/core/contract';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-contract-'));
process.env.DB_BACKEND = 'sqlite';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('GET /api/capabilities lists every entry of the core capability catalogue', async () => {
  const { GET } = await import('../src/app/api/capabilities/route');
  const res = GET();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.service, 'af-rsch');
  assert.ok(Array.isArray(body.mcpTools));
  assert.deepEqual(
    body.coreCapabilities,
    catalogue.map(({ id, area, title }) => ({ id, area, title })),
  );
});

test('the MCP tools have no finding under the core MCP contract beyond the accepted ones', async () => {
  const { mcpToolContractFindings } = await import('../src/lib/mcp/contract');
  assert.deepEqual(mcpToolContractFindings(), []);
});

test('a tool that breaks the MCP contract is reported', async () => {
  const { mcpToolContractFindings } = await import('../src/lib/mcp/contract');
  const findings = mcpToolContractFindings([
    {
      name: 'rsch_web_fetch',
      description: '',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      scopes: ['rsch:search:read'],
      inputSchema: { type: 'object', additionalProperties: false },
    },
  ]);
  // The accepted annotation finding is left out; the missing description is not.
  assert.deepEqual(
    findings.map((f) => `${f.tool}:${f.rule}`),
    ['rsch_web_fetch:description'],
  );
});

test('server start runs the MCP contract check', async () => {
  const checkMcpToolContract = vi.fn();
  vi.doMock('../src/lib/mcp/contract', () => ({ checkMcpToolContract }));
  vi.doMock('../src/lib/db/client', () => ({
    assertRschHaTopology: () => {},
    connectDb: async () => {},
  }));
  vi.doMock('../src/lib/db/migrate', () => ({ runMigrations: async () => {} }));
  vi.doMock('../src/lib/config/index', () => ({
    default: { hydrateFromDatabase: async () => {} },
  }));
  vi.doMock('../src/lib/auth/local', () => ({ assertNoClearLocalAdminPassword: () => {} }));
  vi.doMock('../src/lib/auth/config', () => ({
    assertAuthConfigured: async () => {},
    getAuthMode: async () => ({ mode: 'required', configured: true, reason: 'oidc' }),
  }));
  vi.doMock('../src/lib/config/secrets', () => ({ assertProductionSecrets: () => {} }));
  vi.doMock('../src/lib/rag/scheduler', () => ({ startRagRefreshScheduler: () => {} }));
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');

  const { register } = await import('../src/instrumentation');
  await register();

  assert.equal(checkMcpToolContract.mock.calls.length, 1);
});
