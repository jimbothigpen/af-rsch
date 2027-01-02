import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import {
  acquireDistributedLock,
  checkRateLimit,
  publishChannel,
} from '../src/lib/cache';
import {
  dispatchJobControl,
  registerActiveJob,
  unregisterActiveJob,
} from '../src/lib/agents/deep/jobControl';

const g = globalThis as unknown as {
  _afRschRedis?: unknown;
};

function resetRedisEnv(backend: 'memory' | 'standalone' = 'memory') {
  process.env.REDIS_BACKEND = backend;
  if (backend === 'standalone') {
    process.env.REDIS_URL = 'redis://127.0.0.1:6379';
  } else {
    delete process.env.REDIS_URL;
  }
  delete g._afRschRedis;
  getBootstrapConfig(true);
}

test('expired lock is not released by its old owner', async () => {
  resetRedisEnv('memory');
  try {
    const lockName = `test-lock-expiry-${Date.now()}`;
    const releaseOwner1 = await acquireDistributedLock(lockName, 40);
    assert.ok(releaseOwner1 !== null, 'owner 1 should acquire lock');

    // Wait for owner 1 lock to run out
    await new Promise((r) => setTimeout(r, 80));

    const releaseOwner2 = await acquireDistributedLock(lockName, 5000);
    assert.ok(releaseOwner2 !== null, 'owner 2 should acquire expired lock');

    // Old owner attempts to release; must NOT release owner 2's lock
    await releaseOwner1();

    const releaseOwner3 = await acquireDistributedLock(lockName, 5000);
    assert.equal(
      releaseOwner3,
      null,
      'owner 3 must not acquire lock while owner 2 still holds it',
    );

    // Owner 2 releases its own lock; now owner 3 can acquire
    await releaseOwner2();
    const releaseOwner3After = await acquireDistributedLock(lockName, 5000);
    assert.ok(
      releaseOwner3After !== null,
      'owner 3 should acquire lock after owner 2 releases',
    );
    await releaseOwner3After();
  } finally {
    delete process.env.REDIS_BACKEND;
    delete g._afRschRedis;
    getBootstrapConfig(true);
  }
});

test('failed publish is visible in dispatchJobControl reply', async () => {
  resetRedisEnv('memory');
  try {
    const res = await dispatchJobControl('remote-job-no-redis', {
      action: 'cancel',
      reason: 'test',
    });

    assert.equal(res.deliveredLocally, false);
    assert.equal(res.ok, true);
    assert.equal(res.published, false);
    assert.equal(res.delivery, 'accepted locally');
  } finally {
    delete process.env.REDIS_BACKEND;
    delete g._afRschRedis;
    getBootstrapConfig(true);
  }
});

test('dispatchJobControl reports delivered when Redis publish succeeds and accepted locally when publish throws', async () => {
  resetRedisEnv('standalone');
  try {
    g._afRschRedis = {
      publish: async () => 1,
    };

    const okPub = await publishChannel('job:probe:control', { action: 'cancel' });
    assert.equal(okPub, true);

    const deliveredRes = await dispatchJobControl('remote-job-redis-ok', {
      action: 'cancel',
      reason: 'test',
    });
    assert.equal(deliveredRes.deliveredLocally, false);
    assert.equal(deliveredRes.ok, true);
    assert.equal(deliveredRes.published, true);
    assert.equal(deliveredRes.delivery, 'delivered');

    // Now simulate Redis publish failure
    g._afRschRedis = {
      publish: async () => {
        throw new Error('ECONNREFUSED');
      },
    };

    const failedPub = await publishChannel('job:probe:control', {
      action: 'cancel',
    });
    assert.equal(failedPub, false);

    const failedRes = await dispatchJobControl('remote-job-redis-fail', {
      action: 'cancel',
      reason: 'test',
    });
    assert.equal(failedRes.deliveredLocally, false);
    assert.equal(failedRes.ok, true);
    assert.equal(failedRes.published, false);
    assert.equal(failedRes.delivery, 'accepted locally');
  } finally {
    delete process.env.REDIS_BACKEND;
    delete process.env.REDIS_URL;
    delete g._afRschRedis;
    getBootstrapConfig(true);
  }
});

test('dispatchJobControl reports delivered when job is active locally', async () => {
  resetRedisEnv('memory');
  const jobId = `local-job-${Date.now()}`;
  let cancelled = false;
  registerActiveJob({
    jobId,
    cancelJob: () => {
      cancelled = true;
    },
    cancelSubagent: () => false,
    retrySubagent: () => ({ ok: false }),
    approvePlan: () => false,
    steer: () => undefined,
  });

  try {
    const res = await dispatchJobControl(jobId, {
      action: 'cancel',
      reason: 'local test',
    });
    assert.equal(cancelled, true);
    assert.equal(res.deliveredLocally, true);
    assert.equal(res.ok, true);
    assert.equal(res.delivery, 'delivered');
  } finally {
    unregisterActiveJob(jobId);
    delete process.env.REDIS_BACKEND;
    delete g._afRschRedis;
    getBootstrapConfig(true);
  }
});

test('checkRateLimit enforces limits in memory mode and fails open on Redis error', async () => {
  resetRedisEnv('memory');
  try {
    const bucket = `rl-test-${Date.now()}`;
    const r1 = await checkRateLimit(bucket, 2, 60);
    assert.equal(r1.allowed, true);
    assert.equal(r1.remaining, 1);

    const r2 = await checkRateLimit(bucket, 2, 60);
    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 0);

    const r3 = await checkRateLimit(bucket, 2, 60);
    assert.equal(r3.allowed, false);
    assert.equal(r3.remaining, 0);

    // Redis store error -> fail-open (degraded: true)
    resetRedisEnv('standalone');
    g._afRschRedis = {
      eval: async () => {
        throw new Error('Redis down');
      },
    };
    const rErr = await checkRateLimit(`${bucket}-err`, 2, 60);
    assert.equal(rErr.allowed, true);
    assert.equal(rErr.degraded, true);
  } finally {
    delete process.env.REDIS_BACKEND;
    delete process.env.REDIS_URL;
    delete g._afRschRedis;
    getBootstrapConfig(true);
  }
});

test('in-memory rate limiter uses @agent-fabric/core/auth RateLimiter and lock passes af:rsch: keyPrefix', async () => {
  resetRedisEnv('memory');
  const authRateLimiterCalls: Array<{ windowMs?: number; bucketKey: string; limit: number | null | undefined }> = [];
  const lockCalls: Array<{ keyPrefix?: string }> = [];

  vi.resetModules();
  vi.doMock('@agent-fabric/core/auth', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@agent-fabric/core/auth')>();
    class SpyRateLimiter extends actual.RateLimiter {
      private readonly spyWindowMs: number | undefined;
      constructor(windowMs?: number, maxKeys?: number) {
        super(windowMs, maxKeys);
        this.spyWindowMs = windowMs;
      }
      override check(key: string, rpm: number | null | undefined, now?: number) {
        authRateLimiterCalls.push({ windowMs: this.spyWindowMs, bucketKey: key, limit: rpm });
        return super.check(key, rpm, now);
      }
    }
    return {
      ...actual,
      RateLimiter: SpyRateLimiter,
    };
  });
  vi.doMock('@agent-fabric/core/cache', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@agent-fabric/core/cache')>();
    return {
      ...actual,
      createLock: (opts?: Parameters<typeof actual.createLock>[0]) => {
        lockCalls.push({ keyPrefix: opts?.keyPrefix });
        return actual.createLock(opts);
      },
    };
  });

  try {
    const cache = await import('../src/lib/cache');
    await cache.checkRateLimit(`rl-prefix-${Date.now()}`, 2, 60);
    const release = await cache.acquireDistributedLock(`lock-prefix-${Date.now()}`, 1000);
    if (release) await release();

    assert.equal(authRateLimiterCalls.length, 1);
    assert.equal(authRateLimiterCalls[0]?.windowMs, 60_000);
    assert.equal(authRateLimiterCalls[0]?.limit, 2);

    assert.equal(lockCalls.length, 1);
    assert.match(lockCalls[0]?.keyPrefix ?? '', /^af:rsch:lock:/);
  } finally {
    vi.doUnmock('@agent-fabric/core/auth');
    vi.doUnmock('@agent-fabric/core/cache');
    vi.resetModules();
    delete process.env.REDIS_BACKEND;
    delete process.env.REDIS_URL;
    delete g._afRschRedis;
    getBootstrapConfig(true);
  }
});

test('af-verify.json removes noPlace for in-memory-rate-limiter', () => {
  const verifyConfig = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'af-verify.json'), 'utf8'),
  ) as { alignment?: { noPlace?: Record<string, string> } };
  assert.equal(verifyConfig.alignment?.noPlace?.['in-memory-rate-limiter'], undefined);
});
