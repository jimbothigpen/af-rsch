import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { createMcpHandler, defineMcpEvent } from '@agent-fabric/core/mcp';

const fetched = vi.hoisted(() => [] as string[]);

// Pages are answered here; the URL checks stay real.
vi.mock('../src/lib/utils/urlSecurity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/utils/urlSecurity')>();
  return {
    ...actual,
    fetchWithUrlValidation: async (url: string) => {
      fetched.push(url);
      return new Response(`# Changed page\n\nBody of ${url}`, {
        headers: { 'content-type': 'text/markdown' },
      });
    },
  };
});

const PAGE = 'http://93.184.216.34/changed';
const NEXT_PAGE = 'http://93.184.216.34/next';
const TENANT = 'tenant-a';
const actor = (tenantId: string) => ({
  userId: null,
  groups: [],
  role: 'admin' as const,
  oidcEnabled: false,
  tenantId,
});

let urls: string[] = [];
let requests: { authorization?: string }[] = [];
let server: http.Server;
let serverUrl = '';
let dataDir = '';

const handler = createMcpHandler({
  name: 'af-source',
  version: '1.0.0',
  authenticate: () => ({ subject: 'af-rsch', scopes: ['*'] }),
  tools: [],
  eventOptions: { checkIntervalMs: 50 },
  events: [
    defineMcpEvent({
      name: 'page.changed',
      payloadSchema: z.object({ url: z.string() }),
      check: (_ctx, _args, cursor) => {
        // A first call only says where to start; events follow from there.
        if (cursor === null) return { events: [], cursor: '0' };
        const from = Number(cursor);
        return {
          events: urls.slice(from).map((url, i) => ({
            eventId: `${from + i}:${url}`,
            data: { url },
          })),
          cursor: String(urls.length),
        };
      },
    }),
  ],
});

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-events-'));
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    DB_BACKEND: 'sqlite',
    REDIS_ENABLED: 'false',
    S3_ENABLED: 'false',
    AF_RSCH_RAG_INDEX_TIMEOUT_MS: '1',
  });
  server = http.createServer(async (req, res) => {
    requests.push({ authorization: req.headers.authorization });
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const request = new Request(`${serverUrl}${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: req.method === 'POST' ? (Readable.toWeb(req) as ReadableStream) : undefined,
      signal: abort.signal,
      duplex: 'half',
    } as RequestInit);
    const response = await handler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) return void res.end();
    Readable.fromWeb(response.body as never).on('error', () => res.end()).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  urls = [];
  requests = [];
  fetched.length = 0;
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('AF_RSCH_MCP_EVENTS_')) delete process.env[key];
  }
});

async function collection(name: string, tenantId = TENANT) {
  const { createCollection } = await import('../src/lib/rag/service');
  return createCollection({ name }, actor(tenantId));
}

async function documents(collectionId: string, tenantId = TENANT) {
  const { ragRepo } = await import('../src/lib/rag/repository');
  return ragRepo.listDocumentsByCollectionIds([collectionId], 50, tenantId);
}

function configure(collectionId: string, extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    AF_RSCH_MCP_EVENTS_ENABLED: 'true',
    AF_RSCH_MCP_EVENTS_URL: `${serverUrl}/api/mcp`,
    AF_RSCH_MCP_EVENTS_EVENT: 'page.changed',
    AF_RSCH_MCP_EVENTS_COLLECTION_ID: collectionId,
    AF_RSCH_MCP_EVENTS_TENANT_ID: TENANT,
    AF_RSCH_MCP_EVENTS_TOKEN: 'event-token',
    ...extra,
  });
}

async function start() {
  const { startMcpEventsIngest } = await import('../src/lib/rag/mcpEvents');
  return startMcpEventsIngest({ initialBackoffMs: 50 });
}

test('is off by default: a configured server is never contacted', async () => {
  const target = await collection('Off');
  configure(target.id);
  delete process.env.AF_RSCH_MCP_EVENTS_ENABLED;
  urls = [PAGE];
  expect(await start()).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(requests).toEqual([]);
  expect(await documents(target.id)).toEqual([]);
});

test('ingests the changed URL into the chosen collection of the configured tenant only', async () => {
  const target = await collection('Chosen');
  const other = await collection('Other');
  configure(target.id);
  urls = [PAGE];
  const subscription = await start();
  try {
    await vi.waitFor(async () => expect(await documents(target.id)).toHaveLength(1), {
      timeout: 20_000,
    });
    const [document] = await documents(target.id);
    expect(document).toMatchObject({ sourceUrl: PAGE, tenantId: TENANT });
    expect(await documents(other.id)).toEqual([]);
    expect(fetched).toEqual([PAGE]);
    expect(requests.every((r) => r.authorization === 'Bearer event-token')).toBe(true);
  } finally {
    await subscription?.stop();
  }
  // The saved cursor keeps a restart from ingesting the same event again.
  requests = [];
  const restarted = await start();
  try {
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(fetched).toEqual([PAGE]);
  } finally {
    await restarted?.stop();
  }
});

test('refuses a metadata or internal URL and carries on with the next event', async () => {
  const target = await collection('Refused');
  configure(target.id);
  urls = ['http://169.254.169.254/latest/meta-data', 'http://127.0.0.1/admin', NEXT_PAGE];
  const subscription = await start();
  try {
    await vi.waitFor(async () => expect(await documents(target.id)).toHaveLength(1), {
      timeout: 20_000,
    });
    expect((await documents(target.id))[0]!.sourceUrl).toBe(NEXT_PAGE);
    expect(fetched).toEqual([NEXT_PAGE]);
  } finally {
    await subscription?.stop();
  }
});

test("writes nothing when the collection belongs to another tenant", async () => {
  const foreign = await collection('Foreign', 'tenant-b');
  configure(foreign.id);
  urls = [PAGE];
  const subscription = await start();
  try {
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await documents(foreign.id, 'tenant-b')).toEqual([]);
    expect(fetched).toEqual([]);
  } finally {
    await subscription?.stop();
  }
});

test('an unreachable server neither throws nor blocks, and stops cleanly', async () => {
  const target = await collection('Unreachable');
  configure(target.id, { AF_RSCH_MCP_EVENTS_URL: 'http://127.0.0.1:9/api/mcp' });
  const subscription = await start();
  expect(subscription).not.toBeNull();
  expect(await documents(target.id)).toEqual([]);
  await subscription!.stop();
});

test('incomplete or invalid settings leave the subscription off without throwing', async () => {
  configure('any', { AF_RSCH_MCP_EVENTS_URL: 'not a url' });
  expect(await start()).toBeNull();
  configure('', {});
  expect(await start()).toBeNull();
});
