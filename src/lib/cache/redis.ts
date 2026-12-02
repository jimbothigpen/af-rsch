import Redis, { RedisOptions } from 'ioredis';
import {
  BootstrapRedisConfig,
  getBootstrapConfig,
} from '../config/bootstrap';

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

export function parseSentinelHosts(
  raw: string,
): { host: string; port: number }[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const lastColon = entry.lastIndexOf(':');
      if (lastColon > 0) {
        const host = entry.slice(0, lastColon).trim();
        const port = Number.parseInt(entry.slice(lastColon + 1).trim(), 10);
        return { host, port: Number.isNaN(port) ? 26379 : port };
      }
      return { host: entry, port: 26379 };
    });
}

export function buildRedisOptions(
  cfg: BootstrapRedisConfig,
  overrides?: Partial<RedisOptions>,
): RedisOptions {
  const common: RedisOptions = {
    db: cfg.db || 0,
    ...(cfg.username ? { username: cfg.username } : {}),
    ...(cfg.password ? { password: cfg.password } : {}),
    ...(cfg.tls ? { tls: { rejectUnauthorized: false } } : {}),
    connectTimeout: 4000,
    commandTimeout: 3000,
    maxRetriesPerRequest: 1,
    enableReadyCheck: false,
    lazyConnect: false,
    retryStrategy(times) {
      return Math.min(times * 250, 5000);
    },
    ...overrides,
  };

  if (cfg.backend === 'sentinel') {
    const sentinels = parseSentinelHosts(cfg.sentinelHosts);
    return {
      ...common,
      sentinels,
      name: cfg.sentinelMaster || 'mymaster',
      ...(cfg.sentinelUsername
        ? { sentinelUsername: cfg.sentinelUsername }
        : {}),
      ...(cfg.sentinelPassword
        ? { sentinelPassword: cfg.sentinelPassword }
        : {}),
      ...(cfg.tls ? { sentinelTLS: { rejectUnauthorized: false } } : {}),
      sentinelRetryStrategy(times) {
        return Math.min(times * 250, 5000);
      },
    };
  }

  return common;
}

export function createRedisClient(
  cfg: BootstrapRedisConfig,
  overrides?: Partial<RedisOptions>,
): Redis | null {
  if (cfg.backend === 'memory') return null;

  let client: Redis;
  if (cfg.backend === 'standalone' && cfg.url) {
    client = new Redis(cfg.url, buildRedisOptions(cfg, overrides));
  } else {
    client = new Redis(buildRedisOptions(cfg, overrides));
  }

  client.on('error', (err) => {
    console.warn(`Redis (${cfg.backend}) client error:`, err.message);
  });

  return client;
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
  return createRedisClient(cfg, {
    maxRetriesPerRequest: null,
    commandTimeout: undefined,
  });
}

export async function testRedisConfig(
  cfg: BootstrapRedisConfig,
): Promise<RedisHealthInfo> {
  const start = Date.now();
  if (cfg.backend === 'memory') {
    return {
      backend: 'memory',
      ok: true,
      latencyMs: 0,
      role: 'in-memory',
    };
  }

  const client = createRedisClient(cfg, {
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    sentinelRetryStrategy: () => null,
  });

  if (!client) {
    return {
      backend: cfg.backend,
      ok: false,
      latencyMs: Date.now() - start,
      error: 'Redis client could not be initialized',
    };
  }

  try {
    const pong = await client.ping();
    return {
      backend: cfg.backend,
      ok: pong === 'PONG',
      latencyMs: Date.now() - start,
      ...(cfg.backend === 'sentinel'
        ? { masterName: cfg.sentinelMaster || 'mymaster' }
        : {}),
    };
  } catch (err) {
    return {
      backend: cfg.backend,
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    client.disconnect();
  }
}

export async function checkRedisHealth(): Promise<RedisHealthInfo> {
  const cfg = getBootstrapConfig().redis;
  const start = Date.now();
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
      latencyMs: Date.now() - start,
      error: 'Redis client unavailable',
    };
  }

  try {
    const pong = await client.ping();
    return {
      backend: cfg.backend,
      ok: pong === 'PONG',
      latencyMs: Date.now() - start,
      ...(cfg.backend === 'sentinel'
        ? { masterName: cfg.sentinelMaster || 'mymaster' }
        : {}),
    };
  } catch (err) {
    return {
      backend: cfg.backend,
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
