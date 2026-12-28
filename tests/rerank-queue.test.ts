import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rerank-queue-'));
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

import configManager from '../src/lib/config';
import { rerankWithStatus } from '../src/lib/models/reranker';
import { resetCircuitBreakers, sharedCircuitBreaker } from '../src/lib/models/roles';
import { mockSafeFetchTransport, type MockHttpRequest } from './mockSafeFetch';

const DOCS = ['alpha', 'beta', 'gamma', 'delta'];
const answer = () => Response.json({ results: [{ index: 0, relevance_score: 1 }] });
const hang = () => new Promise<Response>(() => {});
const after = (ms: number, res = answer) =>
  new Promise<Response>((resolve) => setTimeout(() => resolve(res()), ms));

function configure(
  t: TestContext,
  opts: { targets?: number; timeoutMs?: number; budget?: number; total?: number } = {},
) {
  resetCircuitBreakers();
  t.after(resetCircuitBreakers);
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const env = { AF_RSCH_RERANK_BUDGET_MS: opts.budget ?? 2000, AF_RSCH_RERANK_TOTAL_MS: opts.total ?? 5000 };
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = String(value);
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const targets = Array.from({ length: opts.targets ?? 2 }, (_, i) => ({
    providerId: `rr-${i}`,
    modelKey: `rr-${i}`,
    timeoutMs: opts.timeoutMs,
  }));
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) => {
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
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  t.mock.method(console, 'warn', () => {});
  // The duration of each cooldown the service hands to the shared breaker.
  const spy = t.mock.method(sharedCircuitBreaker, 'recordFailure');
  return () =>
    spy.mock.calls.map((c) => [String(c.arguments[0]), c.arguments[1]] as const);
}

const host = (c: MockHttpRequest) => new URL(c.url).hostname.split('.')[0];

/** Answers after `ms` and records how many requests each target had open at once. */
function tracked(t: TestContext, ms: (target: string) => number | null) {
  const open = new Map<string, number>();
  const peak = new Map<string, number>();
  const calls = mockSafeFetchTransport(t, (req) => {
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
test('an answer with `score` alone is still ranked by it', async (t) => {
  configure(t, { targets: 1 });
  mockSafeFetchTransport(t, () => Response.json({ results: [{ index: 0, score: 1 }] }));

  const out = await rerankWithStatus('q', DOCS);

  assert.deepEqual(out.results, [{ index: 0, score: 1 }]);
});

test('4 calls at once: one request per target at a time, all reranked', async (t) => {
  const cooldowns = configure(t);
  const { peak, calls } = tracked(t, () => 60);

  const out = await Promise.all([1, 2, 3, 4].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out.every((o) => o.results), JSON.stringify(out));
  assert.deepEqual([...peak.values()], [1, 1]);
  assert.equal(calls.length, 8);
  assert.deepEqual(cooldowns(), []);
});

test('the per-target limit starts with the request, not with the wait', async (t) => {
  const cooldowns = configure(t, { targets: 1, budget: 200, total: 2000 });
  tracked(t, () => 120);

  const out = await Promise.all([1, 2, 3, 4].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out.every((o) => o.results), JSON.stringify(out));
  assert.deepEqual(cooldowns(), []);
});

test('one hung target: the other answers without waiting and the hung one is not cooled', async (t) => {
  const cooldowns = configure(t);
  mockSafeFetchTransport(t, (req) => (req.url.includes('rr-0') ? hang() : after(30)));

  const started = Date.now();
  const out = await rerankWithStatus('q', DOCS);

  assert.ok(out.results);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.deepEqual(cooldowns(), []);
});

test('both targets hung: each had its full limit, reason timeout, 5 s cooldown', async (t) => {
  const cooldowns = configure(t, { budget: 100 });
  mockSafeFetchTransport(t, hang);

  const out = await rerankWithStatus('q', DOCS);

  assert.equal(out.reason, 'timeout');
  assert.deepEqual(cooldowns().map((c) => c[1]), [5000, 5000]);
});

test('wait over the total: unranked, reason busy, no cooldown for anyone', async (t) => {
  const cooldowns = configure(t, { targets: 1, budget: 5000, total: 200 });
  const calls = mockSafeFetchTransport(t, hang);

  const started = Date.now();
  const out = await Promise.all([1, 2].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(Date.now() - started < 1500);
  assert.deepEqual(out, [
    { results: null, reason: 'busy' },
    { results: null, reason: 'busy' },
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(cooldowns(), []);
});

test('a call that waited is cut by the total before its own limit: no cooldown', async (t) => {
  const cooldowns = configure(t, { targets: 1, budget: 300, total: 450 });
  const calls = mockSafeFetchTransport(t, (_req, i) => (i === 0 ? after(250) : hang()));

  const out = await Promise.all([1, 2].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out[0]);
  assert.ok(out[0].results);
  assert.ok(out[1]);
  assert.equal(out[1].reason, 'busy');
  assert.equal(calls.length, 2);
  assert.deepEqual(cooldowns(), []);
});

test('the line moves on after a request ends, and a later call can use the target', async (t) => {
  configure(t, { targets: 1, budget: 5000, total: 100 });
  const calls = mockSafeFetchTransport(t, (_req, i) => (i === 0 ? hang() : answer()));

  assert.equal((await rerankWithStatus('q', DOCS)).reason, 'busy');
  assert.ok((await rerankWithStatus('q', DOCS)).results);
  assert.equal(calls.length, 2);
});

test('a target that fails while the other is busy leaves the call waiting for it', async (t) => {
  configure(t);
  const calls = mockSafeFetchTransport(t, (req) =>
    req.url.includes('rr-0') ? new Response('boom', { status: 500 }) : after(80),
  );

  const out = await Promise.all([1, 2].map(() => rerankWithStatus('q', DOCS)));

  assert.ok(out.every((o) => o.results), JSON.stringify(out));
  assert.deepEqual(calls.map(host), ['rr-0', 'rr-1', 'rr-1']);
});

test('timeouts in a row back off from 5 s to 180 s and any success resets them', async (t) => {
  let now = 1_000_000;
  const cooldowns = configure(t, { targets: 1, budget: 30 });
  t.mock.method(Date, 'now', () => now);
  let ok = false;
  mockSafeFetchTransport(t, () => (ok ? answer() : hang()));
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

test('the transport limit follows the budget, not its 15000 ms default', async (t) => {
  configure(t, { targets: 1, budget: 20_000, total: 45_000 });
  const real = global.setTimeout;
  const delays: number[] = [];
  t.mock.method(global, 'setTimeout', (fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return real(fn, ms);
  });
  mockSafeFetchTransport(t, answer);

  assert.ok((await rerankWithStatus('q', DOCS)).results);
  assert.ok(!delays.includes(15_000), `timers: ${delays.join(', ')}`);
  assert.ok(delays.some((ms) => ms > 20_000 && ms < 45_000), `timers: ${delays.join(', ')}`);
});

for (const [name, respond] of [
  ['a 500', () => new Response('boom', { status: 500 })],
  ['a connection error', () => Promise.reject(new Error('ECONNREFUSED'))],
] as const) {
  test(`${name} still cools for 180 s`, async (t) => {
    configure(t, { targets: 1 });
    mockSafeFetchTransport(t, respond);
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);

    assert.equal((await rerankWithStatus('q', DOCS)).reason, 'failed');
    now += 179_000;
    assert.equal((await rerankWithStatus('q', DOCS)).reason, 'circuit_open');
  });
}
