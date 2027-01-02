import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';

await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rerank-queue-'));
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
});

import configManager from '../src/lib/config';
import { rerankWithStatus } from '../src/lib/models/reranker';
import { resetCircuitBreakers, sharedCircuitBreaker } from '../src/lib/models/roles';
import { mockSafeFetchTransport, type MockHttpRequest } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

const DOCS = ['alpha', 'beta', 'gamma', 'delta'];
const answer = () => Response.json({ results: [{ index: 0, relevance_score: 1 }] });
const hang = () => new Promise<Response>(() => {});
const after = (ms: number, res = answer) =>
  new Promise<Response>((resolve) => setTimeout(() => resolve(res()), ms));

function configure(
  opts: { targets?: number; timeoutMs?: number; budget?: number; total?: number } = {},
) {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  const keepAlive = setInterval(() => {}, 1000);
  onTestFinished(() => {
    clearInterval(keepAlive);
  });
  const env = { AF_RSCH_RERANK_BUDGET_MS: opts.budget ?? 2000, AF_RSCH_RERANK_TOTAL_MS: opts.total ?? 5000 };
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = String(value);
    onTestFinished(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const targets = Array.from({ length: opts.targets ?? 2 }, (_, i) => ({
    providerId: `rr-${i}`,
    modelKey: `rr-${i}`,
    timeoutMs: opts.timeoutMs,
  }));
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') return { reranker: { enabled: true, targets } };
    if (key === 'modelProviders') {
      return targets.map((target) => ({
        id: target.providerId,
        type: 'openai',
        config: { baseURL: `http://${target.providerId}.test/v1` },
      }));
    }
    return fallback;
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 404 }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // The duration of each cooldown the service hands to the shared breaker.
  const spy = vi.spyOn(sharedCircuitBreaker, 'recordFailure');
  return () =>
    spy.mock.calls.map((c) => [String(c[0]), c[1]] as const);
}

const host = (c: MockHttpRequest) => new URL(c.url).hostname.split('.')[0];

/** Answers after `ms` and records how many requests each target had open at once. */
function tracked(ms: (target: string) => number | null) {
  const open = new Map<string, number>();
  const peak = new Map<string, number>();
  const calls = mockSafeFetchTransport((req) => {
    const name = new URL(req.url).hostname.split('.')[0];
    assert.ok(name);
    const delay = ms(name);
    open.set(name, (open.get(name) ?? 0) + 1);
    peak.set(name, Math.max(peak.get(name) ?? 0, open.get(name)!));
    let closed = false;
    const close = () => {
      if (!closed) open.set(name, open.get(name)! - 1);
      closed = true;
    };
    req.onAbort = close;
    if (delay === null) return hang();
    return after(delay).finally(close);
  });
  return { calls, peak };
}

// fallback field only; the live reranker answers relevance_score
test('an answer with `score` alone is still ranked by it', async () => {
  configure({ targets: 1 });
  mockSafeFetchTransport(() => Response.json({ results: [{ index: 0, score: 1 }] }));

  const out = await rerankWithStatus('q', DOCS);

  assert.deepEqual(out.results, [{ index: 0, score: 1 }]);
});

test('4 calls at once: one request per target at a time, all reranked', async () => {
  const cooldowns = configure();
  const { peak, calls } = tracked(() => 60);

  const out = await Promise.all([1, 2, 3, 4].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out.every((o) => o.results), JSON.stringify(out));
  assert.deepEqual([...peak.values()], [1, 1]);
  assert.equal(calls.length, 8);
  assert.deepEqual(cooldowns(), []);
});

test('the per-target limit starts with the request, not with the wait', async () => {
  const cooldowns = configure({ targets: 1, budget: 200, total: 2000 });
  tracked(() => 120);

  const out = await Promise.all([1, 2, 3, 4].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out.every((o) => o.results), JSON.stringify(out));
  assert.deepEqual(cooldowns(), []);
});

test('one hung target: the other answers without waiting and the hung one is not cooled', async () => {
  const cooldowns = configure();
  mockSafeFetchTransport((req) => (req.url.includes('rr-0') ? hang() : after(30)));

  const started = Date.now();
  const out = await rerankWithStatus('q', DOCS);

  assert.ok(out.results);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.deepEqual(cooldowns(), []);
});

test('both targets hung: each had its full limit, reason timeout, 5 s cooldown', async () => {
  const cooldowns = configure({ budget: 100 });
  mockSafeFetchTransport(hang);

  const out = await rerankWithStatus('q', DOCS);

  assert.equal(out.reason, 'timeout');
  assert.deepEqual(cooldowns().map((c) => c[1]), [5000, 5000]);
});

test('wait over the total: unranked, reason busy, no cooldown for anyone', async () => {
  // Give the queued call a shorter total than the in-flight call so it always
  // times out waiting before the target is freed, even under heavy CPU load.
  const cooldowns = configure({ targets: 1, budget: 5000, total: 400 });
  const calls = mockSafeFetchTransport(hang);

  const started = Date.now();
  const first = rerankWithStatus('q', DOCS);
  process.env.AF_RSCH_RERANK_TOTAL_MS = '80';
  const second = rerankWithStatus('q', DOCS);
  const out = await Promise.all([first, second]);

  assert.ok(Date.now() - started < 1500);
  assert.deepEqual(out, [
    { results: null, reason: 'busy' },
    { results: null, reason: 'busy' },
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(cooldowns(), []);
});

test('a call that waited is cut by the total before its own limit: no cooldown', async () => {
  const cooldowns = configure({ targets: 1, budget: 300, total: 450 });
  const calls = mockSafeFetchTransport((_req, i) => (i === 0 ? after(250) : hang()));

  const out = await Promise.all([1, 2].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out[0]);
  assert.ok(out[0].results);
  assert.ok(out[1]);
  assert.equal(out[1].reason, 'busy');
  assert.equal(calls.length, 2);
  assert.deepEqual(cooldowns(), []);
});

test('the line moves on after a request ends, and a later call can use the target', async () => {
  configure({ targets: 1, budget: 5000, total: 100 });
  const calls = mockSafeFetchTransport((_req, i) => (i === 0 ? hang() : answer()));

  assert.equal((await rerankWithStatus('q', DOCS)).reason, 'busy');
  assert.ok((await rerankWithStatus('q', DOCS)).results);
  assert.equal(calls.length, 2);
});

// Core's `raceFreeTargets` asks only the targets free when a batch starts, so the racing stays here.
test('a target that frees up while another is still being asked is asked too', async () => {
  configure({ targets: 1, budget: 2000 });
  const calls = mockSafeFetchTransport((req) => (req.url.includes('rr-1') ? hang() : after(60)));
  const first = rerankWithStatus('q', DOCS);

  configure({ targets: 2, budget: 2000 });
  const started = Date.now();
  const second = await rerankWithStatus('q', DOCS);

  assert.ok((await first).results);
  assert.ok(second.results);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.deepEqual(calls.map(host).sort(), ['rr-0', 'rr-0', 'rr-1']);
});

test('a target that fails while the other is busy leaves the call waiting for it', async () => {
  configure();
  const calls = mockSafeFetchTransport((req) =>
    req.url.includes('rr-0') ? new Response('boom', { status: 500 }) : after(80),
  );

  const out = await Promise.all([1, 2].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out.every((o) => o.results), JSON.stringify(out));
  assert.deepEqual(calls.map(host), ['rr-0', 'rr-1', 'rr-1']);
});

test('timeouts in a row back off from 5 s to 180 s and any success resets them', async () => {
  let now = 1_000_000;
  const cooldowns = configure({ targets: 1, budget: 30 });
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let ok = false;
  mockSafeFetchTransport(() => (ok ? answer() : hang()));
  const run = async () => {
    const out = await rerankWithStatus('q', DOCS);
    now += 181_000;
    return out;
  };

  for (let i = 0; i < 8; i++) assert.equal((await run()).reason, 'timeout');
  ok = true;
  assert.ok((await run()).results);
  ok = false;
  await run();

  assert.deepEqual(
    cooldowns().map((c) => c[1]),
    [5000, 10000, 20000, 40000, 80000, 160000, 180000, 180000, 5000],
  );
});

test('the transport limit follows the budget, not its 15000 ms default', async () => {
  configure({ targets: 1, budget: 20_000, total: 45_000 });
  const real = global.setTimeout;
  const delays: number[] = [];
  vi.spyOn(global, 'setTimeout').mockImplementation((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return real(fn, ms);
  });
  mockSafeFetchTransport(answer);

  assert.ok((await rerankWithStatus('q', DOCS)).results);
  assert.ok(!delays.includes(15_000), `timers: ${delays.join(', ')}`);
  assert.ok(delays.some((ms) => ms > 20_000 && ms < 45_000), `timers: ${delays.join(', ')}`);
});

for (const [name, respond] of [
  ['a 500', () => new Response('boom', { status: 500 })],
  ['a connection error', () => Promise.reject(new Error('ECONNREFUSED'))],
] as const) {
  test(`${name} still cools for 180 s`, async () => {
    configure({ targets: 1 });
    mockSafeFetchTransport(respond);
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    assert.equal((await rerankWithStatus('q', DOCS)).reason, 'failed');
    now += 179_000;
    assert.equal((await rerankWithStatus('q', DOCS)).reason, 'circuit_open');
  });
}
