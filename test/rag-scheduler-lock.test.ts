import assert from 'node:assert/strict';
import { afterEach, beforeEach, test, vi } from 'vitest';

// During an update the old and the new container run side by side: the
// refresh cycle must keep core's lock for as long as it works.
const mocks = vi.hoisted(() => ({
  renew: vi.fn(),
  release: vi.fn(),
  list: vi.fn(),
  recrawl: vi.fn(),
}));

vi.mock('../src/lib/cache', () => ({
  acquireLockHandle: async () => ({
    token: 1,
    renew: mocks.renew,
    release: mocks.release,
  }),
}));
vi.mock('../src/lib/rag/repository', () => ({
  ragRepo: { listDueDocumentsForRecrawl: mocks.list },
}));
vi.mock('../src/lib/rag/service', () => ({
  recrawlDocument: mocks.recrawl,
  SYSTEM_ADMIN_ACTOR: {},
}));

const MINUTE = 60_000;
const slow = () =>
  new Promise((resolve) =>
    setTimeout(() => resolve({ unchanged: true }), 5 * MINUTE),
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.release.mockResolvedValue(true);
  mocks.recrawl.mockImplementation(slow);
  mocks.list.mockResolvedValue([
    { id: 'a', tenantId: 'default' },
    { id: 'b', tenantId: 'default' },
  ]);
});
afterEach(() => {
  vi.useRealTimers();
});

test('a long cycle renews its lock and stops renewing when done', async () => {
  mocks.renew.mockResolvedValue(true);
  const { runDueRecrawlsOnce } = await import('../src/lib/rag/scheduler');
  const run = runDueRecrawlsOnce(5);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  assert.equal((await run).processed, 2);
  // 10 minutes of work against a 4 minute lock.
  assert.ok(mocks.renew.mock.calls.length >= 3);
  assert.deepEqual(mocks.renew.mock.calls[0], [4 * MINUTE]);

  const calls = mocks.renew.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  assert.equal(mocks.renew.mock.calls.length, calls);
});

for (const [name, lose] of [
  ['is gone', () => mocks.renew.mockResolvedValue(false)],
  ['cannot be renewed', () => mocks.renew.mockRejectedValue(new Error('down'))],
] as const) {
  test(`a cycle whose lock ${name} starts no further document`, async () => {
    lose();
    const { runDueRecrawlsOnce } = await import('../src/lib/rag/scheduler');
    const run = runDueRecrawlsOnce(5);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    assert.equal((await run).processed, 1);
    assert.equal(mocks.recrawl.mock.calls.length, 1);
  });
}
