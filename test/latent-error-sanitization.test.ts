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

vi.mock('../src/lib/models/roles', () => ({
  resolveRoleLLM: () => { throw Object.assign(new Error('private provider credential'), { code: 'EPROVIDER' }); },
  resolveRoleLLMChain: vi.fn(),
  getWriterRoleForMode: vi.fn(),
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
