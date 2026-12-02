import crypto from 'node:crypto';
import {
  getRedisClient,
  getRedisKeyPrefix,
  createRedisSubscriber,
} from './redis';

export {
  checkRedisHealth,
  testRedisConfig,
  isRedisEnabled,
  getRedisClient,
  getRedisKeyPrefix,
  createRedisSubscriber,
} from './redis';

function prefixed(key: string): string {
  const prefix = getRedisKeyPrefix();
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

/**
 * Fail-open cache GET: returns null on cache miss OR Redis outage.
 */
export async function cacheGet<T = unknown>(key: string): Promise<T | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const raw = await client.get(prefixed(key));
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(
      `Redis cacheGet fail-open for "${key}":`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Fail-open cache SET with TTL in seconds.
 */
export async function cacheSet(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.set(
      prefixed(key),
      JSON.stringify(value),
      'EX',
      Math.max(1, Math.floor(ttlSeconds)),
    );
  } catch (err) {
    console.warn(
      `Redis cacheSet fail-open for "${key}":`,
      err instanceof Error ? err.message : err,
    );
  }
}

export async function cacheDel(key: string): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.del(prefixed(key));
  } catch (err) {
    console.warn(
      `Redis cacheDel fail-open for "${key}":`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Fail-open read-through cache wrapper.
 */
export async function cacheGetOrSet<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  const cached = await cacheGet<T>(key);
  if (cached !== null) {
    return cached;
  }
  const value = await loader();
  await cacheSet(key, value, ttlSeconds);
  return value;
}

/**
 * Fail-open Pub/Sub publish (channels are always prefixed so Redis ACL `&af_rsch:*` works).
 */
export async function publishChannel(
  channel: string,
  payload: unknown,
): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  try {
    await client.publish(prefixed(channel), JSON.stringify(payload));
  } catch (err) {
    console.warn(
      `Redis publishChannel fail-open for "${channel}":`,
      err instanceof Error ? err.message : err,
    );
  }
}

export function subscribeChannel(
  channel: string,
  onMessage: (payload: any) => void,
): () => void {
  const sub = createRedisSubscriber();
  if (!sub) return () => undefined;

  const fullChannel = prefixed(channel);
  sub.subscribe(fullChannel).catch((err) => {
    console.warn(
      `Redis subscribeChannel fail-open for "${fullChannel}":`,
      err instanceof Error ? err.message : err,
    );
  });

  sub.on('message', (ch, msg) => {
    if (ch !== fullChannel) return;
    try {
      onMessage(JSON.parse(msg));
    } catch {
      onMessage(msg);
    }
  });

  return () => {
    sub.unsubscribe(fullChannel).catch(() => undefined);
    sub.disconnect();
  };
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  degraded?: boolean;
}

const memoryRateWindows = new Map<string, number[]>();

/**
 * Sliding-window rate limiter backed by Redis ZSET (or in-memory sliding window
 * when Redis is not configured). Fails open if Redis is transiently unreachable.
 */
export async function checkRateLimit(
  bucketKey: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const resetAtMs = now + windowMs;
  const client = getRedisClient();

  if (!client) {
    const windowStart = now - windowMs;
    const prev = (memoryRateWindows.get(bucketKey) || []).filter(
      (ts) => ts > windowStart,
    );
    if (prev.length >= limit) {
      memoryRateWindows.set(bucketKey, prev);
      const oldest = prev[0] ?? now;
      return {
        allowed: false,
        remaining: 0,
        resetAtMs: oldest + windowMs,
        degraded: false,
      };
    }
    prev.push(now);
    memoryRateWindows.set(bucketKey, prev);
    return {
      allowed: true,
      remaining: Math.max(0, limit - prev.length),
      resetAtMs,
      degraded: false,
    };
  }

  const key = prefixed(`ratelimit:${bucketKey}`);
  const member = `${now}:${crypto.randomUUID()}`;
  const windowStart = now - windowMs;

  try {
    const pipeline = client.pipeline();
    pipeline.zremrangebyscore(key, 0, windowStart);
    pipeline.zadd(key, now, member);
    pipeline.zcard(key);
    pipeline.pexpire(key, windowMs);
    const results = await pipeline.exec();
    const count = Number(results?.[2]?.[1] ?? 0);
    const allowed = count <= limit;
    return {
      allowed,
      remaining: Math.max(0, limit - count),
      resetAtMs,
    };
  } catch (err) {
    console.warn(
      `Redis checkRateLimit fail-open for "${bucketKey}":`,
      err instanceof Error ? err.message : err,
    );
    return { allowed: true, remaining: limit, resetAtMs, degraded: true };
  }
}

/**
 * Distributed leader lock using SET NX PX (returns release function or null if already held).
 * When Redis is disabled (single-node mode), grants the lock locally.
 */
export async function acquireDistributedLock(
  lockName: string,
  ttlMs: number,
): Promise<(() => Promise<void>) | null> {
  const client = getRedisClient();
  if (!client) {
    return async () => undefined;
  }

  const key = prefixed(`lock:${lockName}`);
  const token = crypto.randomUUID();
  try {
    const ok = await client.set(key, token, 'PX', ttlMs, 'NX');
    if (ok !== 'OK') return null;

    return async () => {
      try {
        const script =
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
        await client.eval(script, 1, key, token);
      } catch {
        // ignore unlock failure; TTL will expire lock
      }
    };
  } catch (err) {
    console.warn(
      `Redis acquireDistributedLock fail-open for "${lockName}":`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}
