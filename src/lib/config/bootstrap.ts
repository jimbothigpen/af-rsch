import fs from 'node:fs';
import path from 'node:path';
import { getEnvBool, getEnvInt, getEnvOrFile } from './env';
import { mergeRedactedConfig, redactConfigObject } from './secrets';

export type DbBackendType = 'sqlite' | 'postgres';
export type RedisBackendType = 'memory' | 'standalone' | 'sentinel';

export interface BootstrapPostgresConfig {
  url: string;
  readUrl: string;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslMode: 'disable' | 'require' | 'verify-ca' | 'verify-full';
  poolMax: number;
}

export interface BootstrapRedisConfig {
  backend: RedisBackendType;
  url: string;
  sentinelHosts: string;
  sentinelMaster: string;
  username: string;
  password: string;
  sentinelUsername: string;
  sentinelPassword: string;
  db: number;
  tls: boolean;
  keyPrefix: string;
}

export interface BootstrapS3Config {
  enabled: boolean;
  endpoint: string;
  bucket: string;
  region: string;
  forcePathStyle: boolean;
  accessKey: string;
  secretKey: string;
}

export interface BootstrapConfig {
  version: number;
  dbBackend: DbBackendType;
  postgres: BootstrapPostgresConfig;
  redis: BootstrapRedisConfig;
  s3: BootstrapS3Config;
}

export function getBootstrapConfigPath(): string {
  return path.join(
    process.env.DATA_DIR || process.cwd(),
    'data',
    'bootstrap.json',
  );
}

export function isInfraConfigLocked(): boolean {
  return getEnvBool('INFRA_CONFIG_LOCKED', false);
}

function buildEnvSeedConfig(): BootstrapConfig {
  const dbBackendRaw = (getEnvOrFile('DB_BACKEND') || '').toLowerCase();
  const pgUrl = getEnvOrFile('DATABASE_URL', '') || '';
  const pgHost = getEnvOrFile('DATABASE_HOST', '') || '';
  const dbBackend: DbBackendType =
    dbBackendRaw === 'postgres' ||
    dbBackendRaw === 'postgresql' ||
    (!dbBackendRaw && (Boolean(pgUrl) || Boolean(pgHost)))
      ? 'postgres'
      : 'sqlite';

  const redisBackendRaw = (getEnvOrFile('REDIS_BACKEND') || '').toLowerCase();
  const sentinelHosts =
    getEnvOrFile('REDIS_SENTINEL_HOSTS') ||
    getEnvOrFile('REDIS_SENTINEL_NODES') ||
    '';
  const redisUrl = getEnvOrFile('REDIS_URL', '') || '';

  let redisBackend: RedisBackendType = 'memory';
  if (
    redisBackendRaw === 'sentinel' ||
    (!redisBackendRaw && Boolean(sentinelHosts))
  ) {
    redisBackend = 'sentinel';
  } else if (
    redisBackendRaw === 'standalone' ||
    (!redisBackendRaw && Boolean(redisUrl))
  ) {
    redisBackend = 'standalone';
  }

  const sslModeRaw = (
    getEnvOrFile('DATABASE_SSL_MODE', 'require') || 'require'
  ).toLowerCase();
  const sslMode = (
    ['disable', 'require', 'verify-ca', 'verify-full'].includes(sslModeRaw)
      ? sslModeRaw
      : 'require'
  ) as BootstrapPostgresConfig['sslMode'];

  return {
    version: 1,
    dbBackend,
    postgres: {
      url: pgUrl,
      readUrl: getEnvOrFile('DATABASE_READ_URL', '') || '',
      host: pgHost,
      port: getEnvInt('DATABASE_PORT', 5432) ?? 5432,
      database: getEnvOrFile('DATABASE_NAME', 'af_rsch') || 'af_rsch',
      user: getEnvOrFile('DATABASE_USER', 'af_rsch') || 'af_rsch',
      password: getEnvOrFile('DATABASE_PASSWORD', '') || '',
      sslMode,
      poolMax: getEnvInt('DATABASE_POOL_MAX', 15) ?? 15,
    },
    redis: {
      backend: redisBackend,
      url: redisUrl,
      sentinelHosts,
      sentinelMaster:
        getEnvOrFile('REDIS_SENTINEL_MASTER') ||
        getEnvOrFile('REDIS_SENTINEL_MASTER_NAME') ||
        'mymaster',
      username: getEnvOrFile('REDIS_USERNAME', '') || '',
      password: getEnvOrFile('REDIS_PASSWORD', '') || '',
      sentinelUsername: getEnvOrFile('REDIS_SENTINEL_USERNAME', '') || '',
      sentinelPassword: getEnvOrFile('REDIS_SENTINEL_PASSWORD', '') || '',
      db: getEnvInt('REDIS_DB', 0) ?? 0,
      tls: getEnvBool('REDIS_TLS', false),
      keyPrefix: getEnvOrFile('REDIS_KEY_PREFIX', 'af_rsch:') || 'af_rsch:',
    },
    s3: {
      enabled: getEnvBool('S3_ENABLED', false),
      endpoint: getEnvOrFile('S3_ENDPOINT', '') || '',
      bucket: getEnvOrFile('S3_BUCKET', 'af-rsch') || 'af-rsch',
      region: getEnvOrFile('S3_REGION', 'us-east-1') || 'us-east-1',
      forcePathStyle: getEnvBool('S3_FORCE_PATH_STYLE', true),
      accessKey: getEnvOrFile('S3_ACCESS_KEY', '') || '',
      secretKey: getEnvOrFile('S3_SECRET_KEY', '') || '',
    },
  };
}

function deepMergeSeed<T extends Record<string, any>>(
  seed: T,
  saved: Partial<T> | undefined,
): T {
  if (!saved || typeof saved !== 'object') return seed;
  const out: Record<string, any> = { ...seed };
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) continue;
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === 'object'
    ) {
      out[k] = deepMergeSeed(out[k], v);
    } else if (v !== '' || out[k] === '') {
      out[k] = v;
    }
  }
  return out as T;
}

let cachedBootstrap: BootstrapConfig | null = null;

export function getBootstrapConfig(reload = false): BootstrapConfig {
  if (cachedBootstrap && !reload) {
    return cachedBootstrap;
  }

  const seed = buildEnvSeedConfig();
  if (isInfraConfigLocked()) {
    cachedBootstrap = seed;
    return seed;
  }

  const filePath = getBootstrapConfigPath();
  if (fs.existsSync(filePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      cachedBootstrap = deepMergeSeed(seed, saved);
      return cachedBootstrap;
    } catch (err) {
      console.error(
        `Failed to parse bootstrap config at ${filePath}, using env seeds:`,
        err,
      );
    }
  }

  cachedBootstrap = seed;
  return seed;
}

export function getRedactedBootstrapConfig(): BootstrapConfig & {
  locked: boolean;
} {
  const cfg = getBootstrapConfig();
  return {
    ...(redactConfigObject(cfg) as BootstrapConfig),
    locked: isInfraConfigLocked(),
  };
}

export function saveBootstrapConfig(
  incoming: Partial<BootstrapConfig>,
): BootstrapConfig {
  if (isInfraConfigLocked()) {
    throw new Error(
      'Infrastructure bootstrap config is locked by INFRA_CONFIG_LOCKED=true.',
    );
  }

  const current = getBootstrapConfig(true);
  const merged = mergeRedactedConfig(current, {
    ...current,
    ...incoming,
    postgres: {
      ...current.postgres,
      ...(incoming.postgres || {}),
    },
    redis: {
      ...current.redis,
      ...(incoming.redis || {}),
    },
    s3: {
      ...current.s3,
      ...(incoming.s3 || {}),
    },
  }) as BootstrapConfig;

  const filePath = getBootstrapConfigPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2));
  fs.renameSync(tmpPath, filePath);

  cachedBootstrap = merged;
  return merged;
}

export function buildPostgresConnectionString(
  pg: BootstrapPostgresConfig,
  useReadUrl = false,
): string {
  if (useReadUrl && pg.readUrl) return pg.readUrl;
  if (pg.url) return pg.url;
  const userPart = pg.user ? encodeURIComponent(pg.user) : '';
  const passPart = pg.password ? `:${encodeURIComponent(pg.password)}` : '';
  const auth = userPart ? `${userPart}${passPart}@` : '';
  const host = pg.host || 'localhost';
  const port = pg.port || 5432;
  const db = encodeURIComponent(pg.database || 'af_rsch');
  return `postgresql://${auth}${host}:${port}/${db}`;
}
