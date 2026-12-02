import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePg, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, PoolConfig } from 'pg';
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
  _vaneSqlite?: Database.Database;
  _vaneSqliteDb?: SqliteDB;
  _vanePgPool?: Pool;
  _vanePgReadPool?: Pool;
  _vanePgDb?: PostgresDB;
  _vanePgReadDb?: PostgresDB;
};

export function getDbBackend(): DbBackendType {
  return getBootstrapConfig().dbBackend;
}

export function getSqliteInstance(): Database.Database {
  if (!globalForDb._vaneSqlite) {
    const dataDir = process.env.DATA_DIR || process.cwd();
    const dbPath = path.join(dataDir, 'data', 'db.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const sqlite = new Database(dbPath);
    sqlite.pragma('journal_mode = WAL');
    globalForDb._vaneSqlite = sqlite;
  }
  return globalForDb._vaneSqlite;
}

export function getSqliteDb(): SqliteDB {
  if (!globalForDb._vaneSqliteDb) {
    globalForDb._vaneSqliteDb = drizzleSqlite(getSqliteInstance(), {
      schema: sqliteSchema,
    });
  }
  return globalForDb._vaneSqliteDb;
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
  if (!globalForDb._vanePgPool) {
    const cfg = getBootstrapConfig().postgres;
    const pool = new Pool(createPgPoolConfig(cfg, false));
    pool.on('error', (err) => {
      console.error('PostgreSQL primary pool error:', err.message);
    });
    globalForDb._vanePgPool = pool;
  }
  return globalForDb._vanePgPool;
}

export function getPgReadPool(): Pool {
  const cfg = getBootstrapConfig().postgres;
  if (!cfg.readUrl) return getPgPool();
  if (!globalForDb._vanePgReadPool) {
    const pool = new Pool(createPgPoolConfig(cfg, true));
    pool.on('error', (err) => {
      console.error('PostgreSQL read pool error:', err.message);
    });
    globalForDb._vanePgReadPool = pool;
  }
  return globalForDb._vanePgReadPool;
}

export function getPgDb(): PostgresDB {
  if (!globalForDb._vanePgDb) {
    globalForDb._vanePgDb = drizzlePg(getPgPool(), { schema: pgSchema });
  }
  return globalForDb._vanePgDb;
}

export function getPgReadDb(): PostgresDB {
  const cfg = getBootstrapConfig().postgres;
  if (!cfg.readUrl) return getPgDb();
  if (!globalForDb._vanePgReadDb) {
    globalForDb._vanePgReadDb = drizzlePg(getPgReadPool(), {
      schema: pgSchema,
    });
  }
  return globalForDb._vanePgReadDb;
}

export async function closeDbConnections(): Promise<void> {
  if (globalForDb._vanePgReadPool) {
    await globalForDb._vanePgReadPool.end().catch(() => undefined);
    globalForDb._vanePgReadPool = undefined;
    globalForDb._vanePgReadDb = undefined;
  }
  if (globalForDb._vanePgPool) {
    await globalForDb._vanePgPool.end().catch(() => undefined);
    globalForDb._vanePgPool = undefined;
    globalForDb._vanePgDb = undefined;
  }
  if (globalForDb._vaneSqlite) {
    try {
      globalForDb._vaneSqlite.close();
    } catch {
      // ignore
    }
    globalForDb._vaneSqlite = undefined;
    globalForDb._vaneSqliteDb = undefined;
  }
}
