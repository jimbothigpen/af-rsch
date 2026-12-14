import type { Redis, RedisOptions } from 'ioredis';
import {
  REDIS_SUBSCRIBER_OVERRIDES,
  buildRedisOptions,
  createRedisClient as coreCreateRedisClient,
  createRedisClients,
  isRedisConfigured,
  parseSentinelHosts,
  probeRedis,
  resolveRedisConfig,
  type RedisConnectionConfig,
} from '@agent-fabric/core/cache';
import {
  BootstrapRedisConfig,
  getBootstrapConfig,
} from '../config/bootstrap';

export {
  REDIS_SUBSCRIBER_OVERRIDES,
  buildRedisOptions,
  createRedisClients,
  isRedisConfigured,
  parseSentinelHosts,
  probeRedis,
  resolveRedisConfig,
};

export interface RedisHealthInfo {
  backend: 'memory' | 'standalone' | 'sentinel';
  ok: boolean;
  latencyMs: number;
  role?: string;
  masterName?: string;
  error?: string;
}

const globalForRedis = globalThis as unknown as {
  _afRschRedis?: Redis;
  _afRschRedisSub?: Redis;
};

export function createRedisClient(
  cfg: RedisConnectionConfig,
  overrides?: Partial<RedisOptions>,
): Redis | null {
  return coreCreateRedisClient(cfg, {
    overrides,
    log: (message) => console.warn(`Redis (${cfg.backend}):`, message),
  });
}

export function isRedisEnabled(): boolean {
  return getBootstrapConfig().redis.backend !== 'memory';
}

export function getRedisKeyPrefix(): string {
  return getBootstrapConfig().redis.keyPrefix || 'af_rsch:';
}

export function getRedisClient(): Redis | null {
  const cfg = getBootstrapConfig().redis;
  if (cfg.backend === 'memory') return null;
  if (!globalForRedis._afRschRedis) {
    globalForRedis._afRschRedis = createRedisClient(cfg) ?? undefined;
  }
  return globalForRedis._afRschRedis ?? null;
}

export function createRedisSubscriber(): Redis | null {
  const cfg = getBootstrapConfig().redis;
  if (cfg.backend === 'memory') return null;
  return coreCreateRedisClient(cfg, {
    role: 'subscriber',
    log: (message) => console.warn(`Redis (${cfg.backend}) subscriber:`, message),
  });
}

export async function testRedisConfig(
  cfg: BootstrapRedisConfig,
): Promise<RedisHealthInfo> {
  if (cfg.backend === 'memory') {
    return {
      backend: 'memory',
      ok: true,
      latencyMs: 0,
      role: 'in-memory',
    };
  }

  const client = createRedisClient(cfg);
  if (!client) {
    return {
      backend: cfg.backend,
      ok: false,
      latencyMs: 0,
      error: 'Redis client could not be initialized',
    };
  }

  try {
    const res = await probeRedis(client);
    return {
      backend: cfg.backend,
      ok: res.ok,
      latencyMs: res.latencyMs,
      ...(res.error ? { error: res.error } : {}),
      ...(cfg.backend === 'sentinel'
        ? { masterName: cfg.sentinelMaster || 'mymaster' }
        : {}),
    };
  } finally {
    client.disconnect();
  }
}

export async function checkRedisHealth(): Promise<RedisHealthInfo> {
  const cfg = getBootstrapConfig().redis;
  if (cfg.backend === 'memory') {
    return {
      backend: 'memory',
      ok: true,
      latencyMs: 0,
      role: 'in-memory',
    };
  }

  const client = getRedisClient();
  if (!client) {
    return {
      backend: cfg.backend,
      ok: false,
      latencyMs: 0,
      error: 'Redis client unavailable',
    };
  }

  const res = await probeRedis(client);
  return {
    backend: cfg.backend,
    ok: res.ok,
    latencyMs: res.latencyMs,
    ...(res.error ? { error: res.error } : {}),
    ...(cfg.backend === 'sentinel'
      ? { masterName: cfg.sentinelMaster || 'mymaster' }
      : {}),
  };
}
