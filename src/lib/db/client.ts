import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { drizzle as drizzleSqlite, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePg, NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { ConnectionOptions } from 'node:tls';
import type { Pool, PoolConfig } from 'pg';
import {
  assertHaTopology,
  createDbClient,
  HaTopologyError,
  type DbClient,
  type HaTopology,
} from '@agent-fabric/core/db';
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

export type SqliteDB = BetterSQLite3Database<typeof sqliteSchema>;
export type PostgresDB = NodePgDatabase<typeof pgSchema>;

const globalForDb = globalThis as unknown as {
  _afRschClient?: DbClient;
  _afRschConnect?: Promise<DbClient>;
  _afRschSqliteDb?: SqliteDB;
  _afRschPgDb?: PostgresDB;
  _afRschPgReadDb?: PostgresDB;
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

async function openDbClient(): Promise<DbClient> {
  if (getDbBackend() !== 'postgres') {
    // Core turns foreign keys on and sets a 5 s busy timeout.
    return createDbClient({
      backend: 'sqlite',
      dataDir: getEnvOrFile('DATA_DIR') || process.cwd(),
    });
  }

  const cfg = getBootstrapConfig().postgres;
  const databaseUrl = buildPostgresConnectionString(cfg, false);
  // An address carrying its own SSL parameters decides for itself, unless
  // DB_SSL is set too: core refuses that combination.
  const addressDecides =
    !getEnvOrFile('DB_SSL') &&
    [databaseUrl, cfg.readUrl || databaseUrl].every((url) => URL_SSL_PARAMS.test(url));

  const client = await createDbClient({
    backend: 'postgres',
    databaseUrl,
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
  const sqlite = getSqliteInstance();
  globalForDb._afRschSqliteDb ??= drizzleSqlite(sqlite, { schema: sqliteSchema });
  return globalForDb._afRschSqliteDb;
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
  const pool = getPgPool();
  globalForDb._afRschPgDb ??= drizzlePg(pool, { schema: pgSchema });
  return globalForDb._afRschPgDb;
}

/** The replica when a read URL is set, else the primary. Reads only. */
export function getPgReadDb(): PostgresDB {
  if (!connectedPg().readPool) return getPgDb();
  globalForDb._afRschPgReadDb ??= drizzlePg(getPgReadPool(), { schema: pgSchema });
  return globalForDb._afRschPgReadDb;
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

export function assertRschHaTopology(
  env: Record<string, string | undefined> = process.env,
): HaTopology {
  if (env === process.env) {
    const cfg = getBootstrapConfig(true);
    assertSentinelHostsPresent(cfg.redis.backend === 'sentinel', cfg.redis.sentinelHosts);
    const cache =
      cfg.redis.backend === 'standalone' ? 'redis' : cfg.redis.backend;
    return assertHaTopology({
      backend: cfg.dbBackend,
      cache,
      env: env as NodeJS.ProcessEnv,
    });
  }
  const nodeEnv = env as NodeJS.ProcessEnv;
  const dbBackendRaw = (coreGetEnvOrFile('DB_BACKEND', nodeEnv) || '').toLowerCase();
  const databaseUrl = coreGetEnvOrFile('DATABASE_URL', nodeEnv);
  const pghost = coreGetEnvOrFile('PGHOST', nodeEnv);
  const backend: 'postgres' | 'sqlite' =
    dbBackendRaw === 'postgres' ||
    dbBackendRaw === 'postgresql' ||
    (!dbBackendRaw && Boolean(databaseUrl || pghost))
      ? 'postgres'
      : 'sqlite';
  const redisSentinels = coreGetEnvOrFile('REDIS_SENTINELS', nodeEnv);
  const redisUrl = coreGetEnvOrFile('REDIS_URL', nodeEnv);
  const cache = redisSentinels
    ? 'sentinel'
    : redisUrl
      ? 'redis'
      : 'memory';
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
  return assertHaTopology({
    backend,
    cache,
    env: env as NodeJS.ProcessEnv,
  });
}

export async function closeDbConnections(): Promise<void> {
  const pending = globalForDb._afRschConnect;
  globalForDb._afRschConnect = undefined;
  const client = await pending?.catch(() => undefined);
  globalForDb._afRschClient = undefined;
  globalForDb._afRschSqliteDb = undefined;
  globalForDb._afRschPgDb = undefined;
  globalForDb._afRschPgReadDb = undefined;
  try {
    await client?.close();
  } catch {
    // already closed
  }
}
