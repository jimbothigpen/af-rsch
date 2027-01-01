import type { StreamTextOutput } from '../src/lib/models/types';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-format-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  return { tmpDir };
});

import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import ModelRegistry from '../src/lib/models/registry';
import { closeDbConnections } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';

afterEach(() => {
  vi.restoreAllMocks();
});

const ANSWER = 'Full human answer [1]';

class FormatMockLLM extends BaseLLM<Record<string, unknown>> {
  digestCalls = 0;
  failDigest = false;
  digestDelayMs = 0;
  constructor() {
    super({});
  }
  async generateObject<T>(): Promise<T> {
    return {
      classification: {
        skipSearch: true,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'q',
    } as T;
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    for (const chunk of ANSWER.split(' ')) {
      yield { contentChunk: `${chunk} `, toolCallChunk: [], done: false };
    }
    yield { contentChunk: '', toolCallChunk: [], done: true };
  }
  async generateText() {
    this.digestCalls += 1;
    if (this.digestDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, this.digestDelayMs));
    }
    if (this.failDigest) throw new Error('digest llm down');
    return { content: 'Terse digest [1]', toolCalls: [], additionalInfo: {} };
  }
  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    throw new Error('not used');
  }
}

class MockEmbedding extends BaseEmbedding<Record<string, unknown>> {
  async embedText(): Promise<number[][]> {
    return [[0.1]];
  }
  async embedChunks(): Promise<number[][]> {
    return [[0.1]];
  }
}

function rpc(token: string, name: string, args: Record<string, unknown>) {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
}

async function call(
  post: (req: Request) => Promise<Response>,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await post(rpc(token, name, args));
  assert.equal(res.status, 200);
  const body = await res.json();
  return JSON.parse(body.result.content[0].text);
}

test('executeSearch formats preserve source detail, complete full output, and bounded fallback', async () => {
  const { executeSearch } = await import('../src/lib/search/executeSearch');
  const { default: APISearchAgent } = await import('../src/lib/agents/search/api');
  const { fallbackAgenticDigest } = await import('../src/lib/agents/search/digest');
  const answer = 'Human answer [1]. '.repeat(1500);
  const rawSources = [{
    content: 'Evidence '.repeat(100),
    metadata: { title: 'Doc', url: 'https://example.com/a' },
  }];
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => new FormatMockLLM());
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => new MockEmbedding({}));
  vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (session: import('../src/lib/session').default, input: import('../src/lib/agents/search/types').SearchAgentInput) => {
    session.emit('data', { type: 'response', data: answer });
    session.emit('data', { type: 'searchResults', data: rawSources });
    session.emit('end', {});
    setImmediate(() => input.config.onDigestSettled?.(null));
  });
  const input = {
    query: 'q',
    sources: ['web' as const],
    chatModel: { providerId: 'mock', key: 'm' },
    embeddingModel: { providerId: 'mock', key: 'e' },
  };
  const full = await executeSearch({ ...input, format: 'full', responseFormat: 'metadata-only' });
  assert.equal(full.message, answer);
  assert.deepEqual(full.citations, [{ title: 'Doc', url: 'https://example.com/a' }]);
  assert.equal(full.sources, undefined);
  const brief = await executeSearch({ ...input, format: 'brief' });
  assert.equal(brief.message, fallbackAgenticDigest(answer));
  assert.equal(brief.digestFallback, true);
  assert.ok(brief.message!.length <= 12002);
  const legacyFull = await executeSearch({ ...input, responseFormat: 'full' });
  assert.ok(legacyFull.sources?.[0] && rawSources[0]);
  assert.equal(legacyFull.sources?.[0].content, rawSources[0].content);
  const legacySummary = await executeSearch({ ...input, responseFormat: 'summary-only' });
  assert.deepEqual(legacySummary.sources, [{ title: 'Doc', url: 'https://example.com/a' }]);
  const legacyMeta = await executeSearch({ ...input, responseFormat: 'metadata-only' });
  assert.equal(legacyMeta.message, undefined);
  assert.ok(legacyMeta.sources?.[0]);
  assert.equal(legacyMeta.sources?.[0].snippet?.length, 240);
  assert.equal(fallbackAgenticDigest('<think>hidden</think>Visible<uiblock>hidden</uiblock>'), 'Visible');
});

test('MCP format: precedence, backcompat, digest fallback, and deep digest caching', async () => {
  const llm = new FormatMockLLM();
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation(async () => [
    {
      id: 'mock',
      name: 'mock',
      chatModels: [{ key: 'm' }],
      embeddingModels: [{ key: 'e' }],
    },
  ] as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => llm);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => new MockEmbedding({}));

  try {
    await runMigrations();
    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    const { POST } = await import('../src/app/api/mcp/route');
    const { token, apiKey: fmtKey } = await createApiKey(
      { name: 'fmt', scopes: ['rsch:search:read'], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    );
    const search = (args: Record<string, unknown>) =>
      call(POST, token, 'rsch_research_search', { query: 'q', ...args });

    const defaulted = await search({});
    assert.equal(defaulted.message, 'Terse digest [1]');
    assert.deepEqual(defaulted.citations, []);
    assert.equal(defaulted.sources, undefined);
    assert.equal(defaulted.digestFallback, undefined);
    assert.equal(llm.digestCalls, 1);

    const explicitBrief = await search({ format: 'brief' });
    assert.equal(explicitBrief.message, 'Terse digest [1]');

    const full = await search({ format: 'full' });
    assert.equal(full.message.trim(), ANSWER);
    assert.deepEqual(full.citations, []);
    assert.equal(full.sources, undefined);
    assert.equal(llm.digestCalls, 2);

    const formatWins = await search({
      format: 'brief',
      responseFormat: 'full',
    });
    assert.equal(formatWins.message, 'Terse digest [1]');
    assert.equal(formatWins.sources, undefined);

    const fullBeatsLegacyMeta = await search({
      format: 'full',
      responseFormat: 'metadata-only',
    });
    assert.equal(fullBeatsLegacyMeta.message.trim(), ANSWER);

    const callsBeforeLegacy = llm.digestCalls;
    const legacySummary = await search({ responseFormat: 'summary-only' });
    assert.equal(legacySummary.message.trim(), ANSWER);
    assert.deepEqual(legacySummary.sources, []);
    assert.equal(legacySummary.citations, undefined);

    const legacyFull = await search({ responseFormat: 'full' });
    assert.equal(legacyFull.message.trim(), ANSWER);
    assert.deepEqual(legacyFull.sources, []);

    const legacyMeta = await search({ responseFormat: 'metadata-only' });
    assert.equal(legacyMeta.message, undefined);
    assert.deepEqual(legacyMeta.sources, []);
    assert.equal(llm.digestCalls, callsBeforeLegacy);

    llm.failDigest = true;
    const fallback = await search({});
    assert.equal(fallback.digestFallback, true);
    assert.equal(fallback.message, ANSWER);
    llm.failDigest = false;

    const jobId = 'job_fmt';
    const now = new Date().toISOString();
    const longReport = `# Report\n${'Detailed finding [1]. '.repeat(1500)}`;
    assert.ok(longReport.length > 12000);
    await dbRepo.createResearchJob({
      id: jobId,
      chatId: 'async_job_fmt',
      messageId: 'msg_job_fmt',
      userId: `key:${fmtKey.id}`,
      status: 'completed',
      effort: 'deep',
      query: 'deep q',
      configJson: {},
      planJson: null,
      sourceRegistryJson: [
        { citationId: 1, title: 'Doc', url: 'https://example.com/a' },
      ],
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    await dbRepo.putResearchJobArtifact({
      id: 'art_fmt_report',
      jobId,
      key: 'final_report',
      kind: 'draft',
      contentText: longReport,
      s3Key: null,
      createdBy: 'writer',
      createdAt: now,
    });
    const deep = (args: Record<string, unknown>) =>
      call(POST, token, 'rsch_research_result', { jobId, ...args });

    llm.digestCalls = 0;
    llm.digestDelayMs = 50;
    const concurrent = await Promise.all([deep({}), deep({}), deep({})]);
    for (const out of concurrent) {
      assert.equal(out.message, 'Terse digest [1]');
      assert.deepEqual(out.citations, [
        { title: 'Doc', url: 'https://example.com/a' },
      ]);
      assert.equal(out.report, undefined);
      assert.equal(out.uiBlocks, undefined);
    }
    assert.equal(llm.digestCalls, 1);
    assert.equal(
      (await dbRepo.getResearchJob(jobId))?.agenticDigest,
      'Terse digest [1]',
    );

    const noModelLookup = vi.spyOn(ModelRegistry.prototype, 'getActiveProviders');
    // vi.spyOn hands back the spy installed above: keep its models for later, drop its calls.
    const withModels = noModelLookup.getMockImplementation()!;
    noModelLookup.mockClear().mockImplementation(async () => {
      throw new Error('models unavailable');
    });
    const cached = await deep({ format: 'brief' });
    assert.equal(noModelLookup.mock.calls.length, 0);
    assert.equal(cached.message, 'Terse digest [1]');
    assert.equal(llm.digestCalls, 1);

    const deepFull = await deep({ format: 'full' });
    assert.equal(deepFull.report, longReport);
    assert.deepEqual(deepFull.citations, [
      { title: 'Doc', url: 'https://example.com/a' },
    ]);
    assert.equal(deepFull.message, undefined);
    assert.equal(llm.digestCalls, 1);

    const deepFormatWins = await deep({
      format: 'full',
      responseFormat: 'summary-only',
    });
    assert.equal(deepFormatWins.report, longReport);

    const legacyDeepSummary = await deep({ responseFormat: 'summary-only' });
    assert.equal(legacyDeepSummary.report.length, 12000);
    assert.deepEqual(legacyDeepSummary.sources, [
      { citationId: 1, title: 'Doc', url: 'https://example.com/a' },
    ]);
    assert.deepEqual(legacyDeepSummary.uiBlocks, []);

    const legacyDeepFull = await deep({ responseFormat: 'full' });
    assert.equal(legacyDeepFull.report, longReport);

    const legacyDeepMeta = await deep({ responseFormat: 'metadata-only' });
    assert.equal(legacyDeepMeta.report, undefined);
    assert.equal(legacyDeepMeta.message, undefined);
    assert.deepEqual(legacyDeepMeta.uiBlockKinds, []);
    assert.equal(llm.digestCalls, 1);
    assert.equal(noModelLookup.mock.calls.length, 0);
    noModelLookup.mockImplementation(withModels);

    const failJobId = 'job_fmt_fail';
    await dbRepo.createResearchJob({
      id: failJobId,
      chatId: 'async_job_fmt_fail',
      messageId: 'msg_job_fmt_fail',
      userId: `key:${fmtKey.id}`,
      status: 'completed',
      effort: 'deep',
      query: 'deep q2',
      configJson: {},
      planJson: null,
      sourceRegistryJson: [],
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    await dbRepo.putResearchJobArtifact({
      id: 'art_fmt_fail_report',
      jobId: failJobId,
      key: 'final_report',
      kind: 'draft',
      contentText: '<think>x</think>Short report [1]',
      s3Key: null,
      createdBy: 'writer',
      createdAt: now,
    });
    llm.failDigest = true;
    const failed = await call(POST, token, 'rsch_research_result', {
      jobId: failJobId,
    });
    assert.equal(failed.digestFallback, true);
    assert.equal(failed.message, 'Short report [1]');
    assert.equal(
      (await dbRepo.getResearchJob(failJobId))?.agenticDigest ?? null,
      null,
    );
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
