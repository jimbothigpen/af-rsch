import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createIntervalRunner: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  listDue: vi.fn(),
  recrawl: vi.fn(),
}));

vi.mock('@agent-fabric/core/ops', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/ops')>();
  mocks.createIntervalRunner.mockImplementation(actual.createIntervalRunner);
  return { ...actual, createIntervalRunner: mocks.createIntervalRunner };
});
vi.mock('../src/lib/cache', () => ({ acquireLockHandle: mocks.acquire }));
vi.mock('../src/lib/rag/repository', () => ({
  ragRepo: { listDueDocumentsForRecrawl: mocks.listDue },
}));
vi.mock('../src/lib/rag/service', () => ({
  recrawlDocument: mocks.recrawl,
  SYSTEM_ADMIN_ACTOR: { userId: 'system', role: 'admin' },
}));

import {
  runDueRecrawlsOnce,
  startRagRefreshScheduler,
  stopRagRefreshScheduler,
} from '../src/lib/rag/scheduler';

const ENABLED = 'AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED';
const POLL = 'AF_RSCH_RAG_REFRESH_POLL_SECONDS';

beforeEach(() => {
  delete process.env[ENABLED];
  delete process.env[POLL];
  mocks.createIntervalRunner.mockClear();
  mocks.release.mockReset().mockResolvedValue(undefined);
  mocks.acquire.mockReset().mockResolvedValue({ release: mocks.release });
  mocks.listDue.mockReset().mockResolvedValue([]);
  mocks.recrawl.mockReset().mockResolvedValue({ unchanged: true });
});

afterEach(() => {
  stopRagRefreshScheduler();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env[ENABLED];
  delete process.env[POLL];
});

describe('RAG refresh scheduler', () => {
  test('delegates to the core interval runner with an unref timer, once', () => {
    startRagRefreshScheduler();
    startRagRefreshScheduler();
    expect(mocks.createIntervalRunner).toHaveBeenCalledTimes(1);
    expect(mocks.createIntervalRunner.mock.calls[0]![0]).toMatchObject({
      intervalMs: 300_000,
      unref: true,
    });
  });

  test.each([
    ['default', undefined, 300],
    ['minimum', '1', 30],
    ['maximum', '999999', 86_400],
    ['in range', '45', 45],
  ])('is enabled by default and polls at the %s interval', async (_name, raw, seconds) => {
    if (raw !== undefined) process.env[POLL] = raw;
    vi.useFakeTimers();
    startRagRefreshScheduler();
    await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
    expect(mocks.listDue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.listDue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    expect(mocks.listDue).toHaveBeenCalledTimes(2);
  });

  test('does not start when disabled', async () => {
    process.env[ENABLED] = 'false';
    vi.useFakeTimers();
    startRagRefreshScheduler();
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(mocks.createIntervalRunner).not.toHaveBeenCalled();
    expect(mocks.listDue).not.toHaveBeenCalled();
  });

  test('the timer does not keep the process alive', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    startRagRefreshScheduler();
    const timers = [...spy.mock.results, ...intervalSpy.mock.results].map(
      (r) => r.value as NodeJS.Timeout,
    );
    expect(timers).toHaveLength(1);
    expect(timers[0]!.hasRef()).toBe(false);
  });

  test('stop cancels later ticks and a later start works again', async () => {
    vi.useFakeTimers();
    startRagRefreshScheduler();
    stopRagRefreshScheduler();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocks.listDue).not.toHaveBeenCalled();
    startRagRefreshScheduler();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.listDue).toHaveBeenCalledTimes(1);
  });

  test('releases the lock after a run and after a failed run', async () => {
    await runDueRecrawlsOnce(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    mocks.listDue.mockRejectedValueOnce(new Error('db down'));
    await expect(runDueRecrawlsOnce(1)).rejects.toThrow('db down');
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });
});
