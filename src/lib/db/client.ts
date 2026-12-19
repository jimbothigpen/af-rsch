import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePg, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, PoolConfig } from 'pg';
import {
  assertHaTopology,
  HaTopologyError,
  type DbClient,
  type HaTopology,
} from '@agent-fabric/core/db';
import * as sqliteSchema from './schema.sqlite';
import * as pgSchema from './schema.pg';
import {
  BootstrapPostgresConfig,
  DbBackendType,
  buildPostgresConnectionString,
  getBootstrapConfig,
} from '../config/bootstrap';

export type SqliteDB = BetterSQLite3Database<typeof sqliteSchema>;
export type PostgresDB = NodePgDatabase<typeof pgSchema>;

const globalForDb = globalThis as unknown as {
  _afRschSqlite?: Database.Database;
  _afRschSqliteDb?: SqliteDB;
  _afRschPgPool?: Pool;
  _afRschPgReadPool?: Pool;
  _afRschPgDb?: PostgresDB;
  _afRschPgReadDb?: PostgresDB;
};

export function getDbBackend(): DbBackendType {
  return getBootstrapConfig().dbBackend;
}

export function getSqliteInstance(): Database.Database {
  if (!globalForDb._afRschSqlite) {
    const dataDir = process.env.DATA_DIR || process.cwd();
    const dbPath = path.join(dataDir, 'data', 'db.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const sqlite = new Database(dbPath);
    sqlite.pragma('journal_mode = WAL');
    globalForDb._afRschSqlite = sqlite;
  }
  return globalForDb._afRschSqlite;
}

export function getSqliteDb(): SqliteDB {
  if (!globalForDb._afRschSqliteDb) {
    globalForDb._afRschSqliteDb = drizzleSqlite(getSqliteInstance(), {
      schema: sqliteSchema,
    });
  }
  return globalForDb._afRschSqliteDb;
}

export function createPgPoolConfig(
  pgCfg: BootstrapPostgresConfig,
  useReadUrl = false,
): PoolConfig {
  const connectionString = buildPostgresConnectionString(pgCfg, useReadUrl);
  const ssl =
    pgCfg.sslMode === 'disable'
      ? false
      : pgCfg.sslMode === 'verify-full' || pgCfg.sslMode === 'verify-ca'
        ? { rejectUnauthorized: true }
        : { rejectUnauthorized: false };

  return {
    connectionString,
    ssl,
    max: pgCfg.poolMax || 15,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 5000,
    allowExitOnIdle: true,
  };
}

export function getPgPool(): Pool {
  if (!globalForDb._afRschPgPool) {
    const cfg = getBootstrapConfig().postgres;
    const pool = new Pool(createPgPoolConfig(cfg, false));
    pool.on('error', (err) => {
      console.error('PostgreSQL primary pool error:', err.message);
    });
    globalForDb._afRschPgPool = pool;
  }
  return globalForDb._afRschPgPool;
}

export function getPgReadPool(): Pool {
  const cfg = getBootstrapConfig().postgres;
  if (!cfg.readUrl) return getPgPool();
  if (!globalForDb._afRschPgReadPool) {
    const pool = new Pool(createPgPoolConfig(cfg, true));
    pool.on('error', (err) => {
      console.error('PostgreSQL read pool error:', err.message);
    });
    globalForDb._afRschPgReadPool = pool;
  }
  return globalForDb._afRschPgReadPool;
}

export function getPgDb(): PostgresDB {
  if (!globalForDb._afRschPgDb) {
    globalForDb._afRschPgDb = drizzlePg(getPgPool(), { schema: pgSchema });
  }
  return globalForDb._afRschPgDb;
}

export function getPgReadDb(): PostgresDB {
  const cfg = getBootstrapConfig().postgres;
  if (!cfg.readUrl) return getPgDb();
  if (!globalForDb._afRschPgReadDb) {
    globalForDb._afRschPgReadDb = drizzlePg(getPgReadPool(), {
      schema: pgSchema,
    });
  }
  return globalForDb._afRschPgReadDb;
}

export function getCoreDbClient(): DbClient {
  if (getDbBackend() === 'postgres') {
    const readPool = getBootstrapConfig().postgres.readUrl ? getPgReadPool() : null;
    return {
      backend: 'postgres',
      db: getPgDb() as any,
      pool: getPgPool(),
      readDb: readPool ? (getPgReadDb() as any) : null,
      readPool,
      async close() {},
    };
  }
  const dataDir = process.env.DATA_DIR || process.cwd();
  return {
    backend: 'sqlite',
    db: getSqliteDb() as any,
    sqlite: getSqliteInstance(),
    path: path.join(dataDir, 'data', 'db.sqlite'),
    close() {},
  };
}

const SENTINEL_HOSTS_REQUIRED =
  'REDIS_BACKEND=sentinel requires REDIS_SENTINELS (or legacy REDIS_SENTINEL_HOSTS); refusing to start without sentinel hosts.';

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
  const dbBackendRaw = (env.DB_BACKEND || '').toLowerCase();
  const backend: 'postgres' | 'sqlite' =
    dbBackendRaw === 'postgres' ||
    dbBackendRaw === 'postgresql' ||
    (!dbBackendRaw && Boolean(env.DATABASE_URL || env.PGHOST))
      ? 'postgres'
      : 'sqlite';
  const cache = env.REDIS_SENTINELS
    ? 'sentinel'
    : env.REDIS_URL
      ? 'redis'
      : 'memory';
  // Mirrors the bootstrap resolver: an explicit REDIS_BACKEND (even whitespace)
  // wins; blank host values are unset and fall through to the legacy names.
  const rawBackend = env.REDIS_BACKEND ?? '';
  const sentinelHosts =
    [env.REDIS_SENTINELS, env.REDIS_SENTINEL_HOSTS, env.REDIS_SENTINEL_NODES].find(
      (v) => v !== undefined && v.trim() !== '',
    ) ?? '';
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
  if (globalForDb._afRschPgReadPool) {
    await globalForDb._afRschPgReadPool.end().catch(() => undefined);
    globalForDb._afRschPgReadPool = undefined;
    globalForDb._afRschPgReadDb = undefined;
  }
  if (globalForDb._afRschPgPool) {
    await globalForDb._afRschPgPool.end().catch(() => undefined);
    globalForDb._afRschPgPool = undefined;
    globalForDb._afRschPgDb = undefined;
  }
  if (globalForDb._afRschSqlite) {
    try {
      globalForDb._afRschSqlite.close();
    } catch {
      // ignore
    }
    globalForDb._afRschSqlite = undefined;
    globalForDb._afRschSqliteDb = undefined;
  }
}
