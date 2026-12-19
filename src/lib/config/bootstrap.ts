import fs from 'node:fs';
import path from 'node:path';
import { resolveRedisConfig } from '@agent-fabric/core/cache';
import { getEnvOrFile as coreGetEnvOrFile } from '@agent-fabric/core/config';
import { HaTopologyError } from '@agent-fabric/core/db';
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

// Legacy af-rsch Redis names, accepted for one release. Canonical names win.
const LEGACY_REDIS_NAMES: Record<string, string> = {
  REDIS_SENTINEL_HOSTS: 'REDIS_SENTINELS',
  REDIS_SENTINEL_NODES: 'REDIS_SENTINELS',
  REDIS_SENTINEL_MASTER: 'REDIS_MASTER_NAME',
  REDIS_SENTINEL_MASTER_NAME: 'REDIS_MASTER_NAME',
};

// Canonical Redis variables read through af-core. REDIS_BACKEND is handled separately.
const CANONICAL_REDIS_NAMES = [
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

// Deprecation warnings fire once per process per legacy variable name.
const warnedLegacyNames = new Set<string>();

/** Test hook: clears the once-per-process deprecation state. */
export function resetRedisEnvWarningsForTests(): void {
  warnedLegacyNames.clear();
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

/** Whitespace-only values count as unset. */
function presentRedisVar(name: string): string | undefined {
  const raw = readRedisVar(name);
  return raw !== undefined && raw.trim() !== '' ? raw : undefined;
}

/**
 * Builds the env for core's resolver. Secret files are read here, so core
 * never reads a *_FILE itself. Canonical names win; legacy names fill gaps.
 */
function buildRedisEnv(): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv;
  for (const name of CANONICAL_REDIS_NAMES) {
    const value = presentRedisVar(name);
    if (value !== undefined) env[name] = value;
  }
  for (const [legacy, canonical] of Object.entries(LEGACY_REDIS_NAMES)) {
    const value = presentRedisVar(legacy);
    if (value !== undefined && env[canonical] === undefined) {
      env[canonical] = value;
    }
  }
  if (env.REDIS_KEY_PREFIX === undefined) env.REDIS_KEY_PREFIX = 'af_rsch:';
  return env;
}

function warnLegacyRedisNames(): void {
  const fresh = Object.keys(LEGACY_REDIS_NAMES).filter(
    (name) => presentRedisVar(name) !== undefined && !warnedLegacyNames.has(name),
  );
  if (fresh.length === 0) return;
  for (const name of fresh) warnedLegacyNames.add(name);
  console.warn(
    `Deprecated Redis env names in use: ${fresh.join(', ')}. ` +
      'Use REDIS_SENTINELS and REDIS_MASTER_NAME; canonical names win when both are set. ' +
      'Legacy names are accepted for one release.',
  );
}

/**
 * Resolves Redis config through af-core. An explicit REDIS_BACKEND always
 * wins, as on the previous release. Sentinels or a URL infer a backend only
 * when REDIS_BACKEND is unset.
 */
function resolveRedisSeed(): BootstrapRedisConfig {
  warnLegacyRedisNames();
  const core = resolveRedisConfig(buildRedisEnv());

  const explicitRaw = readRedisVar('REDIS_BACKEND') ?? '';
  let backend: RedisBackendType = core.backend;
  if (explicitRaw !== '') {
    const explicit = explicitRaw.trim().toLowerCase();
    if (explicit === 'sentinel') backend = 'sentinel';
    else if (explicit === 'standalone') backend = 'standalone';
    else backend = 'memory';
  }

  return {
    backend,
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

/**
 * Refuses a sentinel backend with no hosts. Runs on the effective (merged)
 * config, so hosts saved in bootstrap.json count, and the locked path, which
 * ignores the saved file, is checked too.
 */
function assertSentinelHosts(cfg: BootstrapConfig): void {
  if (cfg.redis.backend === 'sentinel' && !cfg.redis.sentinelHosts.trim()) {
    throw new HaTopologyError(
      'REDIS_BACKEND=sentinel requires REDIS_SENTINELS (or legacy REDIS_SENTINEL_HOSTS); refusing to start without sentinel hosts.',
    );
  }
}

function effectiveBootstrapConfig(seed: BootstrapConfig): BootstrapConfig {
  if (isInfraConfigLocked()) return seed;

  const filePath = getBootstrapConfigPath();
  if (fs.existsSync(filePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return deepMergeSeed(seed, saved);
    } catch (err) {
      console.error(
        `Failed to parse bootstrap config at ${filePath}, using env seeds:`,
        err,
      );
    }
  }
  return seed;
}

/**
 * Loads the effective config and caches it. The sentinel check runs on every
 * path when `assert` is true, including cache hits, so a cached partial config
 * still refuses. Only the save path passes `assert: false`, so a partial config
 * can be repaired through the admin API.
 */
function loadEffectiveBootstrapConfig(
  reload: boolean,
  opts: { assert: boolean },
): BootstrapConfig {
  if (cachedBootstrap && !reload) {
    if (opts.assert) assertSentinelHosts(cachedBootstrap);
    return cachedBootstrap;
  }

  const effective = effectiveBootstrapConfig(buildEnvSeedConfig());
  if (opts.assert) assertSentinelHosts(effective);
  cachedBootstrap = effective;
  return effective;
}

export function getBootstrapConfig(reload = false): BootstrapConfig {
  return loadEffectiveBootstrapConfig(reload, { assert: true });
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

  const current = loadEffectiveBootstrapConfig(true, { assert: false });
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
