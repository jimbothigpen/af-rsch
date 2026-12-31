import { afterEach, expect, test, vi } from 'vitest';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { AgUiSessionBridge } from '../src/lib/agui';
import APISearchAgent from '../src/lib/agents/search/api';
import SessionManager from '../src/lib/session';
import dbRepo from '../src/lib/db/repository';
import { logger } from '../src/lib/logger';
import { getResearchJobSnapshot, startAsyncResearchJob } from '../src/lib/agents/deep/jobRunner';
import { subscribeJobEvents, type JobEventEnvelope } from '../src/lib/agents/deep/jobEvents';
import type { SearchAgentInput } from '../src/lib/agents/search/types';
import { NextRequest } from 'next/server';
import * as sessionAuth from '../src/lib/auth/session';
import * as apiKeyAuth from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';
import { publishJobEvent } from '../src/lib/agents/deep/jobEvents';
import { SubagentCoordinator, type SubagentCoordinatorOptions } from '../src/lib/agents/deep/subagentCoordinator';
import { SourceRegistry } from '../src/lib/agents/deep/sourceRegistry';
import { JobScratchpad } from '../src/lib/agents/deep/scratchpad';
import { DeepResearchOrchestrator } from '../src/lib/agents/deep/orchestrator';
import { streamResearchJob } from '../src/lib/a2a';
import * as coreChatModel from '../src/lib/models/coreChatModel';
import type { DeepResearchOrchestratorInput } from '../src/lib/agents/deep/types';

vi.mock('../src/lib/models/roles', () => ({
  resolveRoleLLM: () => { throw Object.assign(new Error('private provider credential'), { code: 'EPROVIDER' }); },
  resolveRoleLLMChain: vi.fn(),
  getWriterRoleForMode: vi.fn(),
}));

vi.mock('../src/lib/mcp/client', () => ({
buildNativeMcpTools: async () => ({ tools: [], servers: [] }),
}));

const secret = 'private database connection string';
afterEach(() => vi.restoreAllMocks());

for (const payload of [{ data: secret }, { message: secret }, {}]) {
  test(`AG-UI session error uses fixed text for ${JSON.stringify(payload)}`, () => {
    const events: BaseEvent[] = [];
    const bridge = new AgUiSessionBridge({
      threadId: 'thread', runId: 'run', effort: 'deep', sources: ['web'],
      sessionId: 'session', messageId: 'message', enableInterrupts: false,
      emit: (event) => events.push(event),
    });
    bridge.onSessionEvent('error', payload);
    expect(events.find((event) => event.type === EventType.RUN_ERROR)).toMatchObject({
      type: EventType.RUN_ERROR, message: 'Research run failed',
    });
    expect(JSON.stringify(events)).not.toContain(secret);
  });
}

test('API search emits fixed text and logs error metadata without adding a code', async () => {
  const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  const session = SessionManager.createSession();
  const events: unknown[] = [];
  const unsubscribe = session.subscribe((event, data) => {
    if (event === 'error') events.push(data);
  });
  try {
    await new APISearchAgent().searchAsync(session, {
      chatId: 'chat', messageId: 'message',
      chatHistory: [], followUp: 'query', config: { mode: 'speed', sources: ['web'] },
    } as unknown as SearchAgentInput);
    expect(events).toEqual([{ data: 'Search failed' }]);
    expect(log).toHaveBeenCalledWith('APISearchAgent failed', { errorKind: 'Error', errorCode: 'EPROVIDER' });
  } finally {
    unsubscribe();
  }
});

test('background job persists and publishes fixed failure text and logs metadata', async () => {
  const failure = Object.assign(new Error(secret), { code: 'EDATABASE' });
  vi.spyOn(dbRepo, 'createResearchJob').mockResolvedValue(undefined);
  const update = vi.spyOn(dbRepo, 'updateResearchJob').mockImplementation(async (_id, patch) => {
    if (patch.status === 'planning') throw failure;
  });
  const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  const events: JobEventEnvelope[] = [];
  let done!: () => void;
  const failed = new Promise<void>((resolve) => { done = resolve; });
  const unsubscribe = subscribeJobEvents('sanitized-job', (event) => {
    events.push(event);
    if (event.type === 'failed') done();
  });
  try {
    await startAsyncResearchJob({ jobId: 'sanitized-job', query: 'query' });
    await failed;
    expect(update).toHaveBeenCalledWith('sanitized-job', expect.objectContaining({ status: 'failed', error: 'Research job failed' }));
    expect(events.find((event) => event.type === 'failed')?.data).toEqual({ status: 'failed', error: 'Research job failed' });
    expect(log).toHaveBeenCalledWith('research job failed', { jobId: 'sanitized-job', errorKind: 'Error', errorCode: 'EDATABASE' });
    expect(JSON.stringify(events)).not.toContain(secret);
  } finally {
    unsubscribe();
  }
});

test('snapshot masks stored job and subagent errors, including legacy rows', async () => {
  vi.spyOn(dbRepo, 'getResearchJob').mockResolvedValue({
    id: 'legacy-job', status: 'failed', error: secret,
  } as NonNullable<Awaited<ReturnType<typeof dbRepo.getResearchJob>>>);
  vi.spyOn(dbRepo, 'listResearchJobSubagents').mockResolvedValue([
    { id: 'failed-subagent', status: 'failed', error: secret },
    { id: 'running-subagent', status: 'running', error: null },
  ] as Awaited<ReturnType<typeof dbRepo.listResearchJobSubagents>>);
  vi.spyOn(dbRepo, 'listResearchJobArtifacts').mockResolvedValue([]);
  const snapshot = await getResearchJobSnapshot('legacy-job');
  expect(snapshot?.error).toBe('Research job failed');
  expect(snapshot?.subagents.map((agent) => agent.error)).toEqual(['Subagent failed', null]);
  expect(JSON.stringify(snapshot)).not.toContain(secret);
});

test('snapshot preserves absence of errors', async () => {
  vi.spyOn(dbRepo, 'getResearchJob').mockResolvedValue({
    id: 'healthy-job', status: 'completed', error: null,
  } as NonNullable<Awaited<ReturnType<typeof dbRepo.getResearchJob>>>);
  vi.spyOn(dbRepo, 'listResearchJobSubagents').mockResolvedValue([]);
  vi.spyOn(dbRepo, 'listResearchJobArtifacts').mockResolvedValue([]);
  expect((await getResearchJobSnapshot('healthy-job'))?.error).toBeNull();
});

for (const error of [secret, null]) {
test(`job GET masks stored errors and preserves null (${error === null ? 'null' : 'legacy'})`, async () => {
const { GET } = await import('../src/app/api/jobs/[id]/route');
vi.spyOn(sessionAuth, 'requireAuth').mockResolvedValue({ ok: true, user: null, oidcEnabled: false, openDev: true });
vi.spyOn(dbRepo, 'getResearchJob').mockResolvedValue({ id: 'legacy-get', tenantId: 'default', status: 'failed', error } as NonNullable<Awaited<ReturnType<typeof dbRepo.getResearchJob>>>);
vi.spyOn(dbRepo, 'listResearchJobSubagents').mockResolvedValue([{ id: 'sub', error }] as Awaited<ReturnType<typeof dbRepo.listResearchJobSubagents>>);
vi.spyOn(dbRepo, 'listResearchJobArtifacts').mockResolvedValue([]);
const response = await GET(new NextRequest('http://localhost/api/jobs/legacy-get'), { params: Promise.resolve({ id: 'legacy-get' }) });
expect(response.status).toBe(200);
const body = await response.json();
expect(body.job.error).toBe(error ? 'Research job failed' : null);
expect(body.subagents[0].error).toBe(error ? 'Subagent failed' : null);
expect(JSON.stringify(body)).not.toContain(secret);
});
}

for (const failure of [Object.assign(new Error(secret), { code: 'EPROVIDER' }), secret]) {
test(`subagent lifecycle masks ${typeof failure} failures in state, persistence, events and board`, async () => {
const session = SessionManager.createSession();
const updates: unknown[] = [];
const detach = session.subscribe((_event, data) => updates.push(data));
const events: JobEventEnvelope[] = [];
const unsubscribe = subscribeJobEvents('leaf-failure', (event) => events.push(event));
const persist = vi.spyOn(dbRepo, 'upsertResearchJobSubagent').mockResolvedValue(undefined);
const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
const coordinator = new SubagentCoordinator({
jobId: 'leaf-failure', effort: 'deep', maxConcurrency: 1, maxSubagents: 1,
defaultMaxSteps: 2, defaultTimeoutMs: 0, session,
sourceRegistry: new SourceRegistry(), scratchpad: new JobScratchpad('leaf-failure', { persistToDb: false }),
subagentLlm: {}, verifierLlm: {}, embedding: {}, sources: [], fileIds: [], classification: {},
persistToDb: true, subagentRunnerOverride: async () => { throw failure; },
} as unknown as SubagentCoordinatorOptions);
try {
coordinator.spawn({ specialist: 'web_researcher', goal: 'query' });
await coordinator.wait({ timeoutMs: 0 });
expect(coordinator.getAllStates()[0]).toMatchObject({ status: 'failed', error: 'Subagent failed' });
expect(persist).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', error: 'Subagent failed' }));
expect(JSON.stringify({ events, updates })).not.toContain(secret);
expect(JSON.stringify(events)).toContain('Subagent failed');
expect(JSON.stringify(updates)).toContain('Subagent failed');
expect(log).toHaveBeenCalledWith('subagent failed', expect.objectContaining({ jobId: 'leaf-failure', errorKind: typeof failure === 'string' ? 'string' : 'Error', ...(typeof failure === 'string' ? {} : { errorCode: 'EPROVIDER' }) }));
} finally {
detach();
unsubscribe();
}
});
}

test('orchestrator persists fixed failure text and logs safe error metadata', async () => {
const failure = Object.assign(new Error(secret), { code: 'EPLANNER' });
vi.spyOn(coreChatModel, 'toCoreChatModel').mockImplementation(() => { throw failure; });
vi.spyOn(dbRepo, 'createResearchJob').mockResolvedValue(undefined);
const persist = vi.spyOn(dbRepo, 'updateResearchJob').mockResolvedValue(undefined);
const log = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
await expect(new DeepResearchOrchestrator().run(SessionManager.createSession(), {
jobId: 'planner-failure', query: 'query', standaloneQuery: 'query', chatHistory: [], effort: 'deep', sources: [], fileIds: [], classification: {},
plannerLlm: {}, subagentLlm: {}, verifierLlm: {}, embedding: {}, persistToDb: true,
} as unknown as DeepResearchOrchestratorInput)).rejects.toBe(failure);
expect(persist).toHaveBeenLastCalledWith('planner-failure', expect.objectContaining({ status: 'failed', error: 'Research job failed' }));
expect(log).toHaveBeenCalledWith('research orchestrator failed', { jobId: 'planner-failure', errorKind: 'Error', errorCode: 'EPLANNER' });
});

for (const type of ['subagent', 'ui_block', 'failed'] as const) {
test(`job stream masks legacy ${type} event errors without mutating envelopes`, async () => {
const { GET } = await import('../src/app/api/jobs/[id]/stream/route');
vi.spyOn(apiKeyAuth, 'requireApiKeyOrSession').mockResolvedValue({ ok: true, actor: SYSTEM_ADMIN_ACTOR });
vi.spyOn(dbRepo, 'getResearchJob').mockResolvedValue({ id: 'legacy-stream', tenantId: 'default', status: 'running', error: null } as NonNullable<Awaited<ReturnType<typeof dbRepo.getResearchJob>>>);
vi.spyOn(dbRepo, 'listResearchJobSubagents').mockResolvedValue([]);
vi.spyOn(dbRepo, 'listResearchJobArtifacts').mockResolvedValue([]);
const response = await GET(new NextRequest('http://localhost/api/jobs/legacy-stream/stream'), { params: Promise.resolve({ id: 'legacy-stream' }) });
const reader = response.body!.getReader();
try {
await reader.read();
const subagents = [{ id: 'sub', status: 'failed', error: secret }, { id: 'healthy', error: null }, { id: 'cancelled', status: 'cancelled', error: 'Cancelled' }];
const data = type === 'subagent' ? { subagents } : type === 'ui_block' ? { block: { id: 'board', data: { kind: 'subagent_board', subagents } } } : { status: 'failed', error: secret };
const envelope = publishJobEvent('legacy-stream', type, data);
const text = new TextDecoder().decode((await reader.read()).value);
expect(text).not.toContain(secret);
expect(text).toContain(type === 'failed' ? 'Research job failed' : 'Subagent failed');
expect(text).toContain(`event: ${type}`);
expect(text).toContain(`"seq":${envelope.seq}`);
if (type !== 'failed') {
expect(text).toContain('"error":null');
expect(text).toContain('"error":"Cancelled"');
}
expect(JSON.stringify(envelope)).toContain(secret);
} finally {
await reader.cancel();
}
});
}

test('chat GET masks legacy stored subagent_board errors without mutating stored blocks', async () => {
  const { GET } = await import('../src/app/api/chats/[id]/route');
  vi.spyOn(apiKeyAuth, 'requireApiKeyOrSession').mockResolvedValue({ ok: true, actor: SYSTEM_ADMIN_ACTOR });
  const subagents = [
    { id: 'sub', status: 'failed', error: secret },
    { id: 'healthy', status: 'completed', error: null },
    { id: 'cancelled', status: 'cancelled', error: 'Cancelled' },
  ];
  const blocks = [
    { id: 'txt', type: 'text', data: 'hello' },
    { id: 'board', type: 'ui', data: { kind: 'subagent_board', jobId: 'chat-job', maxConcurrency: 2, subagents } },
  ];
  vi.spyOn(dbRepo, 'findChatById').mockResolvedValue({ id: 'chat-legacy' } as NonNullable<Awaited<ReturnType<typeof dbRepo.findChatById>>>);
  vi.spyOn(dbRepo, 'listMessagesByChatId').mockResolvedValue([
    { id: 'm1', responseBlocks: blocks },
  ] as unknown as Awaited<ReturnType<typeof dbRepo.listMessagesByChatId>>);
  try {
    const response = await GET(new Request('http://localhost/api/chats/chat-legacy'), { params: Promise.resolve({ id: 'chat-legacy' }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    const returned = body.messages[0].responseBlocks;
    expect(returned[0]).toEqual(blocks[0]);
    expect(returned[1].data.jobId).toBe('chat-job');
    expect(returned[1].data.subagents.map((s: { error?: string | null }) => s.error)).toEqual(['Subagent failed', null, 'Cancelled']);
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(JSON.stringify(blocks)).toContain(secret);
  } finally {
    vi.restoreAllMocks();
  }
});

for (const type of ['subagent', 'ui_block'] as const) {
  test(`a2a stream masks legacy ${type} event errors without mutating envelopes`, async () => {
    const jobId = `a2a-legacy-${type}`;
    vi.spyOn(dbRepo, 'getResearchJob').mockResolvedValue({
      id: jobId, tenantId: 'default', status: 'running', error: null,
    } as NonNullable<Awaited<ReturnType<typeof dbRepo.getResearchJob>>>);
    vi.spyOn(dbRepo, 'listResearchJobSubagents').mockResolvedValue([]);
    vi.spyOn(dbRepo, 'listResearchJobArtifacts').mockResolvedValue([]);
    const abort = new AbortController();
    const stream = streamResearchJob(jobId, abort.signal, false);
    try {
      const first = await stream.next();
      expect(first.value?.kind).toBe('task');
      const subagents = [
        { id: 'sub', status: 'failed', error: secret },
        { id: 'healthy', error: null },
        { id: 'cancelled', status: 'cancelled', error: 'Cancelled' },
      ];
      const data = type === 'subagent'
        ? { subagents }
        : { block: { id: 'board', data: { kind: 'subagent_board', subagents } } };
      const envelope = publishJobEvent(jobId, type, data);
      const next = await stream.next();
      const text = JSON.stringify(next.value);
      expect(text).not.toContain(secret);
      if (type === 'subagent') {
        expect(next.value?.kind).toBe('status');
        expect(text).toContain('"event":"subagent"');
        expect(text).toContain('"error":"Subagent failed"');
        expect(text).toContain('"error":null');
        expect(text).toContain('"error":"Cancelled"');
      } else {
        expect(next.value?.kind).toBe('artifact');
        expect(text).toContain('"error":"Subagent failed"');
        expect(text).toContain('"error":null');
        expect(text).toContain('"error":"Cancelled"');
      }
      expect(JSON.stringify(envelope)).toContain(secret);
    } finally {
      abort.abort();
      await stream.return(undefined);
      vi.restoreAllMocks();
    }
  });
}
