import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { ConnectionOptions } from 'node:tls';
import type { Pool, PoolConfig } from 'pg';
import {
  assertHaTopology,
  createDbClient,
  HaTopologyError,
  resolveHaTopology,
  type DbClient as CoreDbClient,
  type HaTopology,
  type PgDbClient,
  type SqliteDbClient,
} from '@agent-fabric/core/db';
import { resolveRedisConfig } from '@agent-fabric/core/cache';
import { getEnvOrFile as coreGetEnvOrFile } from '@agent-fabric/core/config';
import * as sqliteSchema from './schema.sqlite';
import * as pgSchema from './schema.pg';
import {
  BootstrapPostgresConfig,
  DbBackendType,
  buildPostgresConnectionString,
  getBootstrapConfig,
} from '../config/bootstrap';
import { getEnvInt, getEnvOrFile } from '../config/env';
import { errorFields, logger } from '../logger';

/** The shared client, its Drizzle instances bound to the service's tables too. */
type DbClient = CoreDbClient<typeof pgSchema, typeof sqliteSchema>;

export type SqliteDB = SqliteDbClient<typeof sqliteSchema>['db'];
export type PostgresDB = PgDbClient<typeof pgSchema>['db'];

const globalForDb = globalThis as unknown as {
  _afRschClient?: DbClient;
  _afRschConnect?: Promise<DbClient>;
};

export function getDbBackend(): DbBackendType {
  return getBootstrapConfig().dbBackend;
}

const URL_SSL_PARAMS = /[?&](sslmode|ssl|sslrootcert|sslcert|sslkey)=/i;

/**
 * TLS options for both pools. `DB_SSL` wins over the stored `sslMode`, and
 * `DB_SSL_CA_FILE` names the CA to verify against. The modes mean what they
 * mean in `createDbClient`; a stored `verify-ca` verifies like `verify-full`.
 */
function resolvePgSsl(pgCfg: BootstrapPostgresConfig): PoolConfig['ssl'] {
  const fromEnv = getEnvOrFile('DB_SSL')?.trim().toLowerCase();
  const stored = pgCfg.sslMode === 'verify-ca' ? 'verify-full' : pgCfg.sslMode;
  const mode = fromEnv || stored;
  if (mode === 'disable') return false;
  if (mode !== 'require' && mode !== 'verify-full') {
    throw new Error(`Invalid DB_SSL: "${mode}" (expected disable, require, or verify-full)`);
  }

  const caFile = getEnvOrFile('DB_SSL_CA_FILE')?.trim();
  let ca: string | undefined;
  if (caFile) {
    try {
      ca = fs.readFileSync(caFile, 'utf8');
    } catch {
      throw new Error(`Failed to read DB_SSL_CA_FILE: ${caFile}`);
    }
  }
  if (mode === 'verify-full') return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
  // `require` with a CA verifies the certificate chain, not the hostname.
  return ca
    ? { rejectUnauthorized: true, ca, checkServerIdentity: () => undefined }
    : { rejectUnauthorized: false };
}

/** Settings for a single pool outside the shared client (the connection test). */
export function createPgPoolConfig(
  pgCfg: BootstrapPostgresConfig,
  useReadUrl = false,
): PoolConfig {
  return {
    connectionString: buildPostgresConnectionString(pgCfg, useReadUrl),
    ssl: resolvePgSsl(pgCfg),
    max: pgCfg.poolMax || 15,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 5000,
    allowExitOnIdle: true,
  };
}

/**
 * Where the primary pool connects. Core reads the `DB_*` parts itself and
 * refuses an address beside them, so none is passed when the parts are in use:
 * `DB_HOST` is set, or a part is set and no address is configured.
 */
function resolvePgTarget(
  cfg: BootstrapPostgresConfig,
): { databaseUrl: string } | { database?: string; user?: string } {
  const isSet = (name: string) => Boolean(getEnvOrFile(name)?.trim());
  const useParts =
    isSet('DB_HOST') ||
    (!cfg.url && !cfg.host && ['DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'].some(isSet));
  if (!useParts) return { databaseUrl: buildPostgresConnectionString(cfg, false) };
  // The service's own defaults for the parts that the environment leaves out.
  return {
    ...(isSet('DB_NAME') ? {} : { database: 'af_rsch' }),
    ...(isSet('DB_USER') ? {} : { user: 'af_rsch' }),
  };
}

async function openDbClient(): Promise<DbClient> {
  if (getDbBackend() !== 'postgres') {
    // Core turns foreign keys on and sets a 5 s busy timeout.
    return createDbClient<typeof pgSchema, typeof sqliteSchema>({
      backend: 'sqlite',
      sqliteSchema,
      dataDir: getEnvOrFile('DATA_DIR') || process.cwd(),
    });
  }

  const cfg = getBootstrapConfig().postgres;
  const target = resolvePgTarget(cfg);
  const databaseUrl = 'databaseUrl' in target ? target.databaseUrl : '';
  // An address carrying its own SSL parameters decides for itself, unless
  // DB_SSL is set too: core refuses that combination.
  const addressDecides =
    !getEnvOrFile('DB_SSL') &&
    [databaseUrl, cfg.readUrl || databaseUrl].every((url) => URL_SSL_PARAMS.test(url));

  const client = await createDbClient<typeof pgSchema, typeof sqliteSchema>({
    backend: 'postgres',
    pgSchema,
    ...target,
    readUrl: cfg.readUrl,
    pool: {
      max: cfg.poolMax || 15,
      connectTimeoutMs: getEnvInt('DB_CONNECT_TIMEOUT_MS', 5000),
      idleTimeoutMs: getEnvInt('DB_IDLE_TIMEOUT_MS', 15000),
      ...(addressDecides ? {} : { ssl: resolvePgSsl(cfg) as boolean | ConnectionOptions }),
    },
    onPoolError: (error, role) => {
      logger.error('PostgreSQL pool error', { role, ...errorFields(error) });
    },
  });
  if (client.backend === 'postgres') {
    // Scripts and tests may end while connections are idle.
    for (const pool of [client.pool, client.readPool]) {
      if (pool) {
        Object.assign(
          (pool as unknown as { options: Record<string, unknown> }).options,
          { allowExitOnIdle: true },
        );
      }
    }
  }
  return client;
}

/**
 * The one database client, for the service's tables and core's stores. Created
 * on the first call; a failed attempt is forgotten so that the next one retries.
 */
export function connectDb(): Promise<DbClient> {
  globalForDb._afRschConnect ??= openDbClient().then(
    (client) => (globalForDb._afRschClient = client),
    (error) => {
      globalForDb._afRschConnect = undefined;
      throw error;
    },
  );
  return globalForDb._afRschConnect;
}

function connected(): DbClient {
  if (!globalForDb._afRschClient) {
    throw new Error('Database is not connected: await connectDb() first.');
  }
  return globalForDb._afRschClient;
}

function connectedSqlite() {
  const client = connected();
  if (client.backend !== 'sqlite') throw new Error('The database backend is not SQLite.');
  return client;
}

function connectedPg() {
  const client = connected();
  if (client.backend !== 'postgres') throw new Error('The database backend is not PostgreSQL.');
  return client;
}

export function getSqliteInstance(): Database.Database {
  return connectedSqlite().sqlite;
}

export function getSqliteDb(): SqliteDB {
  return connectedSqlite().db;
}

export function getPgPool(): Pool {
  return connectedPg().pool;
}

/** The replica's pool when a read URL is set, else the primary. Reads only. */
export function getPgReadPool(): Pool {
  const client = connectedPg();
  return client.readPool ?? client.pool;
}

export function getPgDb(): PostgresDB {
  return connectedPg().db;
}

/** The replica when a read URL is set, else the primary. Reads only. */
export function getPgReadDb(): PostgresDB {
  const client = connectedPg();
  return client.readDb ?? client.db;
}

/** The client for core's stores. Closing it is left to `closeDbConnections`. */
export function getCoreDbClient(): DbClient {
  return { ...connected(), close: async () => {} };
}

const SENTINEL_HOSTS_REQUIRED =
  'REDIS_BACKEND=sentinel requires REDIS_SENTINELS; refusing to start without sentinel hosts.';

/** Refuses a sentinel backend with blank or whitespace-only hosts. */
function assertSentinelHostsPresent(isSentinel: boolean, hosts: string): void {
  if (isSentinel && !hosts.trim()) {
    throw new HaTopologyError(SENTINEL_HOSTS_REQUIRED);
  }
}

/**
 * `createDbClient`'s rule: an HA deployment needs its shared Redis in the
 * environment. Redis saved in the settings does not count.
 */
function assertEnvHaTopology(
  backend: 'postgres' | 'sqlite',
  env: NodeJS.ProcessEnv,
): HaTopology {
  let cache: 'memory' | 'redis' | 'sentinel' = 'memory';
  if (resolveHaTopology(env).required) {
    try {
      const resolved = resolveRedisConfig(env).backend;
      cache = resolved === 'standalone' ? 'redis' : resolved;
    } catch (error) {
      throw new HaTopologyError((error as Error).message);
    }
  }
  return assertHaTopology({ backend, cache, env });
}

export function assertRschHaTopology(
  env: Record<string, string | undefined> = process.env,
): HaTopology {
  if (env === process.env) {
    const cfg = getBootstrapConfig();
    assertSentinelHostsPresent(cfg.redis.backend === 'sentinel', cfg.redis.sentinelHosts);
    const cache =
      cfg.redis.backend === 'standalone' ? 'redis' : cfg.redis.backend;
    // The settings in force must share Redis too: saved ones can turn it off.
    assertHaTopology({
      backend: cfg.dbBackend,
      cache,
      env: env as NodeJS.ProcessEnv,
    });
    return assertEnvHaTopology(cfg.dbBackend, env as NodeJS.ProcessEnv);
  }
  const nodeEnv = env as NodeJS.ProcessEnv;
  const dbBackendRaw = (coreGetEnvOrFile('DB_BACKEND', nodeEnv) || '').toLowerCase();
  const databaseUrl = coreGetEnvOrFile('DATABASE_URL', nodeEnv);
  const pghost = coreGetEnvOrFile('PGHOST', nodeEnv);
  const dbHost = coreGetEnvOrFile('DB_HOST', nodeEnv);
  const backend: 'postgres' | 'sqlite' =
    dbBackendRaw === 'postgres' ||
    dbBackendRaw === 'postgresql' ||
    (!dbBackendRaw && Boolean(databaseUrl || pghost || dbHost))
      ? 'postgres'
      : 'sqlite';
  const redisSentinels = coreGetEnvOrFile('REDIS_SENTINELS', nodeEnv);
  // Mirrors the bootstrap resolver: an explicit REDIS_BACKEND (even whitespace)
  // wins; blank host values are unset.
  const rawBackend = coreGetEnvOrFile('REDIS_BACKEND', nodeEnv) ?? '';
  const sentinelHosts =
    redisSentinels !== undefined && redisSentinels.trim() !== ''
      ? redisSentinels
      : '';
  assertSentinelHostsPresent(
    rawBackend !== '' ? rawBackend.trim().toLowerCase() === 'sentinel' : Boolean(sentinelHosts.trim()),
    sentinelHosts,
  );
  return assertEnvHaTopology(backend, nodeEnv);
}

export async function closeDbConnections(): Promise<void> {
  const pending = globalForDb._afRschConnect;
  globalForDb._afRschConnect = undefined;
  const client = await pending?.catch(() => undefined);
  globalForDb._afRschClient = undefined;
  try {
    await client?.close();
  } catch {
    // already closed
  }
}
