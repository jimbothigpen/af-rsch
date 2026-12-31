import path from 'node:path';
import { resolveRedisConfig } from '@agent-fabric/core/cache';
import {
  getEnvOrFile as coreGetEnvOrFile,
  hasEncryptionKey,
  isEncryptedSecret,
  loadBootstrapConfig,
  resolveBootstrapPath,
  saveBootstrapConfig as coreSaveBootstrapConfig,
} from '@agent-fabric/core/config';
import { decryptString, encryptString } from './secrets';
import { getEnvBool, getEnvInt, getEnvOrFile } from './env';
import { mergeRedactedConfig, redactConfigObject } from './secrets';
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
 * REDIS_BACKEND is only checked by applyRedisRules, after the saved file has
 * been merged, because the file may supply the URL or hosts it needs.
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

function deepMergeSeed<T extends object>(
  seed: T,
  saved: Partial<T> | undefined,
): T {
  if (!saved || typeof saved !== 'object') return seed;
  const out: Record<string, unknown> = { ...(seed as Record<string, unknown>) };
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) continue;
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      out[k] &&
      typeof out[k] === 'object'
    ) {
      out[k] = deepMergeSeed(
        out[k] as Record<string, unknown>,
        v as Record<string, unknown>,
      );
    } else if (v !== '' || out[k] === '') {
      out[k] = v;
    }
  }
  return out as T;
}

/** True for a URL or connection string that carries a password. */
function urlHasPassword(value: string): boolean {
  try {
    const url = new URL(value);
    return Boolean(url.password) || /password=/i.test(url.search);
  } catch {
    // Not parseable, for example a multi-host or key=value connection string.
    return value.includes('@') || /password=/i.test(value);
  }
}

type SecretField = {
  section: 'postgres' | 'redis' | 's3';
  key: string;
  isSecret?: (value: string) => boolean;
};

/** The bootstrap.json fields that can hold a password. */
const SECRET_FIELDS: SecretField[] = [
  { section: 'postgres', key: 'password' },
  { section: 'postgres', key: 'url', isSecret: urlHasPassword },
  { section: 'postgres', key: 'readUrl', isSecret: urlHasPassword },
  { section: 'redis', key: 'password' },
  { section: 'redis', key: 'sentinelPassword' },
  { section: 'redis', key: 'url', isSecret: urlHasPassword },
  { section: 's3', key: 'secretKey' },
];

/** Returns a copy of config with `change` applied to each non-empty secret field. */
function mapSecretFields<T>(
  config: T,
  change: (value: string, field: SecretField) => string,
): T {
  const out = { ...config } as Record<string, Record<string, unknown>>;
  for (const field of SECRET_FIELDS) {
    const value = out[field.section]?.[field.key];
    if (typeof value !== 'string' || value === '') continue;
    out[field.section] = {
      ...out[field.section],
      [field.key]: change(value, field),
    };
  }
  return out as T;
}

function isClearSecret(value: string, field: SecretField): boolean {
  return !isEncryptedSecret(value) && (field.isSecret?.(value) ?? true);
}

function holdsClearSecret(config: unknown): boolean {
  let found = false;
  mapSecretFields(config, (value, field) => {
    found ||= isClearSecret(value, field);
    return value;
  });
  return found;
}

function encryptSecretFields<T>(config: T): T {
  return mapSecretFields(config, (value, field) =>
    isClearSecret(value, field)
      ? encryptString(value)
      : value,
  );
}

function decryptSecretFields<T>(config: T): T {
  return mapSecretFields(config, (value, field) => {
    try {
      return decryptString(value);
    } catch {
      throw new Error(
        `Cannot decrypt ${field.section}.${field.key} in bootstrap.json: ` +
          'set APP_ENCRYPTION_KEY (or APP_ENCRYPTION_KEY_FILE) to the key it was saved with.',
      );
    }
  });
}

/** Core replaces the file in one step and leaves it readable by the owner only. */
function writeBootstrapFile(filePath: string, content: object): void {
  coreSaveBootstrapConfig(content as Record<string, unknown>, {
    path: filePath,
  });
}

/** Writes an old clear-text file back with its passwords encrypted. */
function encryptOldFile(filePath: string, saved: object): void {
  if (!holdsClearSecret(saved)) return;
  if (!hasEncryptionKey()) {
    warnOnce(
      'bootstrap.json holds passwords in clear text: set APP_ENCRYPTION_KEY (or APP_ENCRYPTION_KEY_FILE) to encrypt them.',
    );
    return;
  }
  try {
    writeBootstrapFile(filePath, encryptSecretFields(saved));
  } catch (err) {
    warnOnce(
      `Failed to encrypt the passwords in bootstrap.json: ${err instanceof Error ? err.message : err}`,
    );
  }
}

/** Reads the saved file, or undefined when it cannot be read or parsed. */
function readBootstrapFile(): Partial<BootstrapConfig> | undefined {
  const filePath = getBootstrapConfigPath();
  let saved: Partial<BootstrapConfig>;
  try {
    // A missing file reads as {}, which leaves the env seeds as they are.
    saved = loadBootstrapConfig({ path: filePath });
  } catch (err) {
    // The parser's message can quote the file, so log kind/code only.
    logger.error('Failed to parse bootstrap config, using env seeds', {
      filePath,
      ...errorFields((err as Error).cause ?? err),
    });
    return undefined;
  }
  encryptOldFile(filePath, saved);
  return saved;
}

/** Env seeds overlaid with the saved file, before the Redis rules. */
function readStoredConfig(): BootstrapConfig {
  const seed = buildEnvSeedConfig();
  const saved = readBootstrapFile();
  // A locked service ignores the file, but an old one is still encrypted.
  if (isInfraConfigLocked() || !saved) return seed;
  return deepMergeSeed(seed, decryptSecretFields(saved));
}

type LoadedConfig = { stored: BootstrapConfig; effective: BootstrapConfig };

let cached: LoadedConfig | null = null;

function loadBootstrap(reload: boolean): LoadedConfig {
  if (cached && !reload) return cached;
  const stored = readStoredConfig();
  cached = { stored, effective: applyRedisRules(stored) };
  return cached;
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

export function saveBootstrapConfig(
  incoming: Partial<BootstrapConfig>,
): BootstrapConfig {
  if (isInfraConfigLocked()) {
    throw new Error(
      'Infrastructure bootstrap config is locked by INFRA_CONFIG_LOCKED=true.',
    );
  }

  // Not the effective config: a save must be able to repair a refused one.
  const current = readStoredConfig();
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

  // Both checks come before the write, so a refused save changes nothing.
  const effective = applyRedisRules(merged);
  if (holdsClearSecret(merged) && !hasEncryptionKey()) {
    throw new Error(
      'Cannot save infrastructure settings: APP_ENCRYPTION_KEY (or APP_ENCRYPTION_KEY_FILE) is required to store passwords.',
    );
  }

  writeBootstrapFile(getBootstrapConfigPath(), encryptSecretFields(merged));

  cached = { stored: merged, effective };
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
