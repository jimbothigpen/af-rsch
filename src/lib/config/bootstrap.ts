import path from 'node:path';
import { resolveRedisConfig } from '@agent-fabric/core/cache';
import {
  createDbInfraStore,
  getEnvOrFile as coreGetEnvOrFile,
  resolveBootstrapPath,
  type InfraConfig,
} from '@agent-fabric/core/config';
import { getEnvBool, getEnvInt, getEnvOrFile } from './env';
import { redactConfigObject } from './secrets';
import { errorFields, logger } from '../logger';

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
  // An explicit path: the file stays under DATA_DIR, not core's default.
  return resolveBootstrapPath({
    path: path.join(
      getEnvOrFile('DATA_DIR') || process.cwd(),
      'data',
      'bootstrap.json',
    ),
  });
}

export function isInfraConfigLocked(): boolean {
  return getEnvBool('INFRA_CONFIG_LOCKED', false);
}

// Redis variables read through af-core. REDIS_BACKEND is handled separately.
const REDIS_NAMES = [
  'REDIS_URL',
  'REDIS_SENTINELS',
  'REDIS_MASTER_NAME',
  'REDIS_USERNAME',
  'REDIS_PASSWORD',
  'REDIS_SENTINEL_USERNAME',
  'REDIS_SENTINEL_PASSWORD',
  'REDIS_DB',
  'REDIS_TLS',
  'REDIS_KEY_PREFIX',
];

// Each of these warnings is logged once per process.
const warned = new Set<string>();

/** Test hook: clears the once-per-process warning state. */
export function resetRedisEnvWarningsForTests(): void {
  warned.clear();
}

function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  logger.warn(message);
}

/**
 * Reads one Redis variable or its *_FILE secret. An unreadable *_FILE throws
 * naming the variable only, never a path or a value.
 */
function readRedisVar(name: string): string | undefined {
  try {
    return coreGetEnvOrFile(name);
  } catch {
    throw new Error(`Redis secret file for ${name}_FILE is unreadable`);
  }
}

/** A host list with no entry, such as "" or " , ", is empty. */
function hasSentinelHosts(raw: string): boolean {
  return raw.split(',').some((host) => host.trim() !== '');
}

/**
 * Builds the env for core's resolver. Secret files are read here, so core
 * never reads a *_FILE itself. Whitespace-only values count as unset.
 */
function buildRedisEnv(): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv;
  for (const name of REDIS_NAMES) {
    const value = readRedisVar(name);
    if (value !== undefined && value.trim() !== '') env[name] = value;
  }
  if (env.REDIS_SENTINELS && !hasSentinelHosts(env.REDIS_SENTINELS)) {
    delete env.REDIS_SENTINELS;
  }
  if (env.REDIS_KEY_PREFIX === undefined) env.REDIS_KEY_PREFIX = 'af_rsch:';
  return env;
}

/**
 * Reads the Redis values from the env through af-core. An explicit
 * REDIS_BACKEND is only checked by applyRedisRules, after the saved store has
 * been merged, because the store may supply the URL or hosts it needs.
 */
function resolveRedisSeed(): BootstrapRedisConfig {
  const core = resolveRedisConfig(buildRedisEnv());
  const explicit = readRedisVar('REDIS_BACKEND')?.trim().toLowerCase();

  return {
    backend: (explicit || core.backend) as RedisBackendType,
    url: core.url ?? '',
    sentinelHosts: core.sentinelHosts ?? '',
    sentinelMaster: core.sentinelMaster ?? 'mymaster',
    username: core.username ?? '',
    password: core.password ?? '',
    sentinelUsername: core.sentinelUsername ?? '',
    sentinelPassword: core.sentinelPassword ?? '',
    db: core.db ?? 0,
    tls: core.tls ?? false,
    keyPrefix: core.keyPrefix || 'af_rsch:',
  };
}

/**
 * The config the service runs with. Sentinel without hosts counts as Redis not
 * configured; core checks every other backend choice and throws on a bad one.
 */
function applyRedisRules(config: BootstrapConfig): BootstrapConfig {
  const { backend, url, sentinelHosts } = config.redis;
  if (backend === 'sentinel' && !hasSentinelHosts(sentinelHosts)) {
    warnOnce(
      'REDIS_BACKEND is sentinel but REDIS_SENTINELS is empty: Redis is treated as not configured.',
    );
    return { ...config, redis: { ...config.redis, backend: 'memory' } };
  }
  const core = resolveRedisConfig({
    REDIS_BACKEND: backend,
    REDIS_URL: url,
    REDIS_SENTINELS: sentinelHosts,
  } as unknown as NodeJS.ProcessEnv);
  return { ...config, redis: { ...config.redis, backend: core.backend } };
}

function buildEnvSeedConfig(): BootstrapConfig {
  const dbBackendRaw = (getEnvOrFile('DB_BACKEND') || '').toLowerCase();
  const pgUrl = getEnvOrFile('DATABASE_URL', '') || '';
  const pgHost = getEnvOrFile('DB_HOST', '') || '';
  const dbBackend: DbBackendType =
    dbBackendRaw === 'postgres' ||
    dbBackendRaw === 'postgresql' ||
    (!dbBackendRaw && (Boolean(pgUrl) || Boolean(pgHost)))
      ? 'postgres'
      : 'sqlite';

  const sslModeRaw = (
    getEnvOrFile('DB_SSL', 'require') || 'require'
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
      port: getEnvInt('DB_PORT', 5432) ?? 5432,
      database: getEnvOrFile('DB_NAME', 'af_rsch') || 'af_rsch',
      user: getEnvOrFile('DB_USER', 'af_rsch') || 'af_rsch',
      password: getEnvOrFile('DB_PASSWORD', '') || '',
      sslMode,
      poolMax: getEnvInt('DB_POOL_MAX', 15) ?? 15,
    },
    redis: resolveRedisSeed(),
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

export function getDbInfraStore() {
  return createDbInfraStore({
    database: async () => {
      const { runMigrations } = await import('../db/migrate');
      const { getCoreDbClient } = await import('../db/client');
      await runMigrations();
      return getCoreDbClient();
    },
    environment: () => buildEnvSeedConfig() as unknown as InfraConfig,
    env: {
      ...process.env,
      AF_BOOTSTRAP_PATH: getBootstrapConfigPath(),
    },
    onImportError: (err) => {
      logger.warn('Failed to import bootstrap.json into database', errorFields(err));
    },
  });
}

type LoadedConfig = { stored: BootstrapConfig; effective: BootstrapConfig };

let cached: LoadedConfig | null = null;

function loadBootstrap(reload: boolean): LoadedConfig {
  if (cached && !reload) return cached;
  const stored = buildEnvSeedConfig();
  cached = { stored, effective: applyRedisRules(stored) };
  return cached;
}

export async function hydrateInfraConfig(): Promise<BootstrapConfig> {
  const started = getBootstrapConfig();
  const saved = await getDbInfraStore().saved();
  const envSeed = {
    ...buildEnvSeedConfig(),
    dbBackend: started.dbBackend,
    postgres: started.postgres,
  };
  const stored: BootstrapConfig = isInfraConfigLocked()
    ? envSeed
    : {
        version:
          typeof saved.version === 'number' ? saved.version : envSeed.version,
        dbBackend: envSeed.dbBackend,
        postgres: envSeed.postgres,
        redis: (saved.redis as BootstrapRedisConfig | undefined) ?? envSeed.redis,
        s3: (saved.s3 as BootstrapS3Config | undefined) ?? envSeed.s3,
      };
  cached = { stored, effective: applyRedisRules(stored) };
  return cached.effective;
}

export function getBootstrapConfig(reload = false): BootstrapConfig {
  return loadBootstrap(reload).effective;
}

/**
 * The settings as configured, for the admin UI. It sends them back on save, so
 * they must not carry the memory fallback of a sentinel setup without hosts.
 */
export function getRedactedBootstrapConfig(): BootstrapConfig & {
  locked: boolean;
} {
  return {
    ...(redactConfigObject(loadBootstrap(false).stored) as BootstrapConfig),
    locked: isInfraConfigLocked(),
  };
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
