import type { Redis } from 'ioredis';
import { RateLimiter } from '@agent-fabric/core/auth';
import {
  createCache,
  createLock,
  createRateLimiter,
  publishChannel as corePublishChannel,
  subscribeChannel as coreSubscribeChannel,
  type AsyncRateLimiter,
  type Lock,
  type LockHandle,
} from '@agent-fabric/core/cache';
import {
  getRedisClient,
  getRedisKeyPrefix,
  createRedisSubscriber,
} from './redis';
import { logger } from '../logger';

export {
  checkRedisHealth,
  testRedisConfig,
  isRedisEnabled,
  getRedisClient,
  getRedisKeyPrefix,
  createRedisSubscriber,
  parseSentinelHosts,
  buildRedisOptions,
  createRedisClient,
  createRedisClients,
  resolveRedisConfig,
  isRedisConfigured,
  probeRedis,
  REDIS_SUBSCRIBER_OVERRIDES,
} from './redis';

function prefixed(key: string): string {
  const prefix = getRedisKeyPrefix();
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

function getCache() {
  return createCache({
    client: getRedisClient(),
    keyPrefix: getRedisKeyPrefix(),
    log: (msg) => logger.warn(msg),
  });
}

/**
 * Fail-open cache GET: returns null on cache miss OR Redis outage.
 */
export async function cacheGet<T = unknown>(key: string): Promise<T | null> {
  return getCache().get<T>(key);
}

/**
 * Fail-open cache SET with TTL in seconds.
 */
export async function cacheSet(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  return getCache().set(key, value, ttlSeconds);
}

export async function cacheDel(key: string): Promise<void> {
  return getCache().del(key);
}

/**
 * Fail-open read-through cache wrapper.
 */
export async function cacheGetOrSet<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  return getCache().getOrSet<T>(key, ttlSeconds, loader);
}

/**
 * Fail-open Pub/Sub publish (channels are always prefixed so Redis ACL `&af_rsch:*` works).
 */
export async function publishChannel(
  channel: string,
  payload: unknown,
): Promise<boolean> {
  return corePublishChannel(getRedisClient(), prefixed(channel), payload);
}

export function subscribeChannel<T = unknown>(
  channel: string,
  onMessage: (payload: T) => void,
): () => void {
  const sub = createRedisSubscriber();
  if (!sub) return () => undefined;

  const fullChannel = prefixed(channel);
  const unsubscribe = coreSubscribeChannel(
    sub,
    fullChannel,
    onMessage as (payload: unknown) => void,
  );

  return () => {
    unsubscribe();
    sub.disconnect();
  };
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  degraded?: boolean;
}

const memoryRateLimiters = new Map<number, RateLimiter>();
let redisRateLimiter: {
  client: Redis;
  keyPrefix: string;
  limiter: AsyncRateLimiter;
} | null = null;

function getMemoryRateLimiter(windowMs: number): RateLimiter {
  let limiter = memoryRateLimiters.get(windowMs);
  if (!limiter) {
    limiter = new RateLimiter(windowMs);
    memoryRateLimiters.set(windowMs, limiter);
  }
  return limiter;
}

function getRedisRateLimiter(client: Redis): AsyncRateLimiter {
  const keyPrefix = prefixed('ratelimit:');
  if (
    !redisRateLimiter ||
    redisRateLimiter.client !== client ||
    redisRateLimiter.keyPrefix !== keyPrefix
  ) {
    redisRateLimiter = {
      client,
      keyPrefix,
      limiter: createRateLimiter({
        client,
        keyPrefix,
        onStoreError: 'open',
        log: (msg) => logger.warn(msg),
      }),
    };
  }
  return redisRateLimiter.limiter;
}

/**
 * Rate limiter backed by `@agent-fabric/core/auth` `RateLimiter` in memory mode
 * and `@agent-fabric/core/cache` `createRateLimiter` when Redis is configured.
 * Fails open if Redis is unreachable.
 */
export async function checkRateLimit(
  bucketKey: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const windowMs = windowSeconds * 1000;
  const client = getRedisClient();
  if (!client) {
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
      return {
        allowed: true,
        remaining: Math.max(0, limit),
        resetAtMs: Date.now() + Math.max(0, windowMs),
        degraded: false,
      };
    }
    const decision = getMemoryRateLimiter(windowMs).check(bucketKey, limit);
    return {
      allowed: decision.allowed,
      remaining: decision.info?.remaining ?? Math.max(0, limit),
      resetAtMs: decision.info?.resetAt ?? Date.now() + windowMs,
      degraded: false,
    };
  }

  const decision = await getRedisRateLimiter(client).check(bucketKey, {
    limit,
    windowMs,
    onStoreError: 'open',
  });

  if (decision.info) {
    return {
      allowed: decision.allowed,
      remaining: decision.info.remaining,
      resetAtMs: decision.info.resetAt,
      degraded: false,
    };
  }

  return {
    allowed: decision.allowed,
    remaining: Math.max(0, limit),
    resetAtMs: Date.now() + windowMs,
    degraded: Boolean(limit > 0 && windowMs > 0),
  };
}

let memoryLock: Lock | null = null;
let redisLock: {
  client: Redis;
  keyPrefix: string;
  lock: Lock;
} | null = null;

function getLock(client: Redis | null): Lock {
  if (!client) {
    if (!memoryLock) {
      memoryLock = createLock({
        keyPrefix: 'af:rsch:lock:',
        onStoreError: 'closed',
        log: (msg) => logger.warn(msg),
      });
    }
    return memoryLock;
  }

  const keyPrefix = prefixed('lock:');
  if (
    !redisLock ||
    redisLock.client !== client ||
    redisLock.keyPrefix !== keyPrefix
  ) {
    redisLock = {
      client,
      keyPrefix,
      lock: createLock({
        client,
        keyPrefix,
        onStoreError: 'closed',
        log: (msg) => logger.warn(msg),
      }),
    };
  }
  return redisLock.lock;
}

/**
 * Acquires a fenced distributed lock via `@agent-fabric/core/cache` `createLock`.
 * Returns a `LockHandle` whose `release()` only releases its own lock, or `null` if held/unavailable.
 */
export async function acquireLockHandle(
  lockName: string,
  ttlMs: number,
): Promise<LockHandle | null> {
  return getLock(getRedisClient()).acquire(lockName, ttlMs);
}

/**
 * Distributed leader lock (returns release function or null if already held).
 * When Redis is disabled (single-node mode), uses an in-memory lock.
 */
export async function acquireDistributedLock(
  lockName: string,
  ttlMs: number,
): Promise<(() => Promise<void>) | null> {
  const handle = await acquireLockHandle(lockName, ttlMs);
  if (!handle) return null;
  return async () => {
    await handle.release();
  };
}
