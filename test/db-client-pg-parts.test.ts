import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import {
  assertRschHaTopology,
  closeDbConnections,
  connectDb,
  getPgPool,
  getPgReadPool,
} from '../src/lib/db/client';

// A real, temporary PostgreSQL with TLS and password authentication.
const PG_BIN = process.env.PG_BIN || '/usr/lib/postgresql/18/bin';
const PASSWORD = 'p@ss:w/rd';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-pg-parts-'));
const data = path.join(dir, 'pg');
const passwordFile = path.join(dir, 'password');
const savedEnv = { ...process.env };
let port = 0;
let started = false;

function run(command: string, args: string[]): void {
  execFileSync(command, args, {
    env: { HOME: process.env.HOME, PATH: process.env.PATH, NODE_ENV: 'test' },
    stdio: 'ignore',
  });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: free } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return free;
}

beforeAll(async () => {
  port = await freePort();
  fs.writeFileSync(passwordFile, `${PASSWORD}\n`, { mode: 0o600 });
  run(`${PG_BIN}/initdb`, ['-D', data, '-U', 'af_rsch', '--auth=scram-sha-256', `--pwfile=${passwordFile}`, '--no-locale']);
  run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(data, 'server.key'), '-out', path.join(data, 'server.crt')]);
  fs.chmodSync(path.join(data, 'server.key'), 0o600);
  run(`${PG_BIN}/pg_ctl`, ['-D', data, '-l', path.join(dir, 'pg.log'), '-o', `-h 127.0.0.1 -p ${port} -k '' -c ssl=on`, '-w', 'start']);
  started = true;
  // createdb over the temporary server's own credentials.
  const { Client } = await import('pg');
  const admin = new Client({ host: '127.0.0.1', port, user: 'af_rsch', password: PASSWORD, database: 'postgres' });
  await admin.connect();
  for (const name of ['af_rsch', 'parts_db', 'url_db', 'replica_db']) {
    await admin.query(`CREATE DATABASE ${name}`);
  }
  await admin.end();
// initdb and a server start take more than the 60 s default on a loaded host.
}, 180_000);

afterAll(async () => {
  await closeDbConnections();
  process.env = savedEnv;
  if (started) run(`${PG_BIN}/pg_ctl`, ['-D', data, '-m', 'immediate', '-w', 'stop']);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Connects with exactly these database variables, and reports what each pool reached. */
async function connectWith(vars: Record<string, string>) {
  await closeDbConnections();
  for (const key of Object.keys(process.env)) {
    if (/^(DB_|DATABASE_|PG)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { DATA_DIR: dir, DB_BACKEND: 'postgres' }, vars);
  getBootstrapConfig(true);
  await connectDb();
  const sql = `SELECT current_database() AS db, current_user AS "user", s.ssl
    FROM pg_stat_ssl s WHERE s.pid = pg_backend_pid()`;
  return {
    primary: (await getPgPool().query(sql)).rows[0],
    read: (await getPgReadPool().query(sql)).rows[0],
  };
}

function parts(extra: Record<string, string> = {}): Record<string, string> {
  return {
    DB_HOST: '127.0.0.1',
    DB_PORT: String(port),
    DB_NAME: 'parts_db',
    DB_USER: 'af_rsch',
    DB_PASSWORD_FILE: passwordFile,
    DB_SSL: 'require',
    ...extra,
  };
}

const url = (database: string) =>
  `postgresql://af_rsch:${encodeURIComponent(PASSWORD)}@127.0.0.1:${port}/${database}`;

test('PostgreSQL: connects from DB_* parts alone, over TLS', async () => {
  const { primary, read } = await connectWith(parts());
  assert.deepEqual(primary, { db: 'parts_db', user: 'af_rsch', ssl: true });
  assert.deepEqual(read, primary);
});

test('PostgreSQL: DB_SSL=disable applies to DB_* parts', async () => {
  const { primary } = await connectWith(parts({ DB_SSL: 'disable' }));
  assert.equal(primary.ssl, false);
});

test('PostgreSQL: DATABASE_READ_URL works beside DB_* parts', async () => {
  const { primary, read } = await connectWith(parts({ DATABASE_READ_URL: url('replica_db') }));
  assert.equal(primary.db, 'parts_db');
  assert.deepEqual(read, { db: 'replica_db', user: 'af_rsch', ssl: true });
});

test('PostgreSQL: unset DB_NAME and DB_USER keep the af_rsch defaults', async () => {
  const vars = parts();
  delete vars.DB_NAME;
  delete vars.DB_USER;
  const { primary } = await connectWith(vars);
  assert.deepEqual(primary, { db: 'af_rsch', user: 'af_rsch', ssl: true });
});

test('PostgreSQL: connects from DATABASE_URL alone', async () => {
  const { primary, read } = await connectWith({
    DATABASE_URL: url('url_db'),
    DATABASE_READ_URL: url('replica_db'),
    DB_SSL: 'require',
  });
  assert.deepEqual(primary, { db: 'url_db', user: 'af_rsch', ssl: true });
  assert.equal(read.db, 'replica_db');
});

test('PostgreSQL: DATABASE_URL together with DB_HOST is still refused', async () => {
  await assert.rejects(connectWith(parts({ DATABASE_URL: url('url_db') })), /Cannot set both/);
});

test('assertRschHaTopology infers PostgreSQL from DB_HOST in a given env', () => {
  assert.doesNotThrow(() =>
    assertRschHaTopology({ DB_HOST: 'db.example', REDIS_URL: 'redis://cache.example', HA_MODE: 'true' }),
  );
});
