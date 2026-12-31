import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished, test } from 'vitest';

import { isPublicError } from '@agent-fabric/core/ops';
import officeParser from 'officeparser';
import type BaseEmbedding from '../src/lib/models/base/embedding';
import UploadManager from '../src/lib/uploads/manager';
import { TransformerEmbedding } from '../src/lib/models/providers';

const fixture = fs.readFileSync(
  path.join(process.cwd(), 'test/fixtures/officeparser-synthetic.docx'),
);
const docxMime =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const expectedText = 'Office parser compatibility regression text.';

test('officeparser 8 produces plain text through upload and RAG extraction paths', async () => {
  const fixturePath = path.join(
    process.cwd(),
    'test/fixtures/officeparser-synthetic.docx',
  );
  const parsed = await officeParser.parseOffice(fixturePath);
  assert.equal((await parsed.to('text')).value.trim(), expectedText);

  const manager = new UploadManager({
    embeddingModel: { embedText: async () => [[1]] } as unknown as BaseEmbedding<Record<string, unknown>>,
  });
  const chunks = await (manager as unknown as {
    extractChunksAndEmbed: (buffer: Buffer, fileType: string, extension: string, name: string) => Promise<{ content: string; embedding: number[] }[]>;
  }).extractChunksAndEmbed(
    fixture,
    docxMime,
    'docx',
    'compatibility.docx',
  );
  assert.equal(chunks[0]!.content, expectedText);
});

test('RAG DOCX path uses officeparser 8 text conversion', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/rag/service.ts'),
    'utf8',
  );
  assert.match(source, /return \(await parsed\.to\('text'\)\)\.value;/);
});

test('transformers 4 feature extraction invocation remains compatible offline', async () => {
  const embedding = new TransformerEmbedding({ model: 'offline-test-model' });
  let received: unknown;
  (embedding as unknown as {
    pipelinePromise: Promise<(texts: string[], options: unknown) => Promise<{ tolist: () => number[][] }>>;
  }).pipelinePromise = Promise.resolve(async (texts: string[], options: unknown) => {
    received = { texts, options };
    return { tolist: () => [[0.25, 0.75]] };
  });

  assert.deepEqual(await embedding.embedText(['offline input']), [[0.25, 0.75]]);
  assert.deepEqual(received, {
    texts: ['offline input'],
    options: { pooling: 'mean', normalize: true },
  });
});

test('af-core, models and verify are pinned to 0.4.26, and the release is 0.4.26', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
  );
  const lock = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8'),
  );
  const changelog = fs.readFileSync(path.join(process.cwd(), 'CHANGELOG.md'), 'utf8');
  assert.equal(pkg.version, '0.4.26');
  assert.equal(lock.version, '0.4.26');
  assert.equal(lock.packages[''].version, '0.4.26');
  assert.match(changelog, /^## \[0\.4\.25\] — 2026-12-30$/m);
  assert.equal(pkg.dependencies['@agent-fabric/core'], '0.4.26');
  assert.equal(pkg.dependencies['@agent-fabric/models'], '0.4.26');
  assert.equal(pkg.devDependencies['@agent-fabric/verify'], '0.4.26');
  assert.equal(pkg.devDependencies['playwright-core'], '1.60.0');
  assert.equal(pkg.dependencies['@modelcontextprotocol/sdk'], undefined);
  assert.doesNotMatch(pkg.scripts.test, /core-esm/);
});

test('no OpenBao configured means no bao resolver, not a startup error', async () => {
  const saved = process.env.OPENBAO_ADDR;
  delete process.env.OPENBAO_ADDR;
  try {
    const { resolveDefaultBaoResolver } = await import('../src/lib/config/secrets');
    assert.equal(resolveDefaultBaoResolver(), undefined);
  } finally {
    if (saved !== undefined) process.env.OPENBAO_ADDR = saved;
  }
});

test('MCP refusals keep their text as PublicError; login without a trusted IP is throttled per username only', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-compat-'));
  process.env.DATA_DIR = dataDir;
  process.env.DB_BACKEND = 'sqlite';
  const { runMigrations } = await import('../src/lib/db/migrate');
  const { closeDbConnections, getSqliteDb } = await import('../src/lib/db/client');
  await runMigrations();
  onTestFinished(async () => {
    await closeDbConnections();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({
    actor: {
      userId: 'compat-user',
      subject: 'compat-user',
      scopes: ['rsch:search:read', 'rsch:rag:read'],
      groups: [],
      role: 'user',
      oidcEnabled: true,
      tenantId: 'default',
    },
  });
  const refusals: [string, Record<string, unknown>, number, string][] = [
    ['rsch_rag_create_collection', { name: '  ' }, 400, 'Collection name is required'],
    ['rsch_rag_delete_document', { id: 'nope' }, 404, 'Document not found'],
    ['rsch_rag_get_document', { id: 'nope' }, 404, 'not found'],
    ['rsch_research_status', { jobId: 'nope' }, 404, 'job not found: nope'],
    ['rsch_research_result', { jobId: 'nope' }, 404, 'job not found: nope'],
    ['rsch_research_cancel', { jobId: 'nope' }, 404, 'job not found: nope'],
    [
      'rsch_research_start',
      { query: 'q', saveToCollection: 'general' },
      403,
      'Forbidden: requires "rsch:rag:write" scope for saveToCollection',
    ],
  ];
  for (const [name, args, status, message] of refusals) {
    const tool = tools.find((candidate) => candidate.name === name)!;
    await assert.rejects(
      async () => tool.handler(args as never, {} as never),
      (err: unknown) => {
        assert.ok(isPublicError(err), `${name} must throw a PublicError`);
        assert.equal(err.status, status, name);
        assert.equal(err.message, message, name);
        return true;
      },
    );
  }

  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  const { apiKeys } = await import('../src/lib/db/schema.sqlite');
  const token = 'af_rsch_live_compat';
  await getSqliteDb().insert(apiKeys).values({
    id: 'compat-key',
    userId: null,
    name: 'compat',
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes: ['rsch:rag:write'],
    rateLimitRpm: 60,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    tenantId: 'default',
  });
  const { POST: mcpPost } = await import('../src/app/api/mcp/route');
  const reply = await mcpPost(
    new Request('http://localhost:3000/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'rsch_rag_delete_document', arguments: { id: 'nope' } },
      }),
    }),
  );
  assert.match(await reply.text(), /Document not found/);

  const { POST: login } = await import('../src/app/api/auth/login/route');
  for (let attempt = 0; attempt < 25; attempt++) {
    const res = await login(
      new Request('http://localhost:3000/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ username: `nobody-${attempt}`, password: 'x' }),
      }),
    );
    assert.equal(res.status, 401, `attempt ${attempt} must not be rate limited`);
  }
});
