import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { Client } from 'pg';

const exec = promisify(execFile);
const pgBin = '/usr/lib/postgresql/18/bin';
const roles = [
  'writerQuality',
  'writerBalanced',
  'writerSpeed',
  'researcher',
  'extractor',
  'classifier',
  'utility',
  'deepPlanner',
  'deepSubagent',
  'deepVerifier',
  'embedding',
  'reranker',
  'ocr',
  'stt',
  'audioUnderstanding',
  'tts',
  'piiGuard',
];
const renamed = (key: string) =>
  key === 'classifier' ? 'decision' : key === 'piiGuard' ? 'pii_guard' : key;
const savedRoles = (tenant: string) =>
  Object.fromEntries(
    roles.map((role, i) => [
      role,
      {
        enabled: i % 2 === 0,
        failOpen: i % 3 === 0,
        targets: [
          {
            modelKey: `${tenant}-${role}`,
            providerId: `${tenant}-provider`,
            timeoutMs: 12345,
            extra: { keep: true },
          },
          { modelKey: `${role}-fallback` },
        ],
        futureOption: { keep: [1, false, null] },
      },
    ]),
  );

async function child(env: Record<string, string>, body: string) {
  const { stdout } = await exec(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', body],
    {
      env: {
        HOME: process.env.HOME!,
        PATH: process.env.PATH!,
        NODE_ENV: 'test',
        AUTH_MODE: 'open-dev',
        APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
        ...env,
      },
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout.trim().split(/\r?\n/).pop()!);
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  return port;
}

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`${backend}: saved role rename preserves targets, documents, tenants and runs once`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-role-migration-'));
    const env: Record<string, string> = { DATA_DIR: dir, DB_BACKEND: backend };
    let sqlite: InstanceType<typeof Database> | undefined;
    let pg: Client | undefined;
    let started = false;
    const pgEnv: NodeJS.ProcessEnv = {
      HOME: process.env.HOME!,
      PATH: process.env.PATH!,
      NODE_ENV: 'test',
    };
    const query = async (sql: string, values: any[] = []): Promise<any[]> =>
      pg
        ? (await pg.query(sql, values)).rows
        : sqlite!.prepare(sql).all(...values);
    const write = async (sql: string, values: any[] = []) =>
      pg ? pg.query(sql, values) : sqlite!.prepare(sql).run(...values);
    try {
      if (backend === 'postgres') {
        const port = await freePort();
        await exec(
          `${pgBin}/initdb`,
          [
            '-D',
            path.join(dir, 'pg'),
            '-A',
            'trust',
            '-U',
            'postgres',
            '--no-locale',
          ],
          { env: pgEnv },
        );
        await exec(
          `${pgBin}/pg_ctl`,
          [
            '-D',
            path.join(dir, 'pg'),
            '-l',
            path.join(dir, 'pg.log'),
            '-o',
            `-h 127.0.0.1 -p ${port} -k ''`,
            '-w',
            'start',
          ],
          { env: pgEnv },
        );
        started = true;
        env.DATABASE_URL = `postgresql://postgres@127.0.0.1:${port}/postgres`;
        env.DB_SSL = 'disable';
        pg = new Client({ connectionString: env.DATABASE_URL });
        await pg.connect();
      } else {
        fs.mkdirSync(path.join(dir, 'data'));
        sqlite = new Database(path.join(dir, 'data', 'db.sqlite'));
      }
      await write(
        `CREATE TABLE app_config (key TEXT NOT NULL, value TEXT NOT NULL, is_secret ${pg ? 'BOOLEAN' : 'INTEGER'} NOT NULL DEFAULT ${pg ? 'false' : '0'}, tenant_id TEXT NOT NULL, created_at ${pg ? 'TIMESTAMPTZ' : 'INTEGER'} NOT NULL, updated_at ${pg ? 'TIMESTAMPTZ' : 'INTEGER'} NOT NULL, PRIMARY KEY (tenant_id, key))`,
      );
      for (const tenant of ['default', 'tenant-b']) {
        for (const key of ['modelRoles', 'runtime_config', 'unrelated']) {
          const value =
            key === 'modelRoles'
              ? savedRoles(tenant)
              : {
                  modelRoles: savedRoles(tenant),
                  preferences: { untouched: tenant },
                  secret: 'opaque-unchanged',
                };
          const params = [key, JSON.stringify(value), tenant];
          await write(
            pg
              ? `INSERT INTO app_config (key,value,tenant_id,created_at,updated_at) VALUES ($1,$2,$3,'2026-01-01','2026-02-01')`
              : `INSERT INTO app_config (key,value,tenant_id,created_at,updated_at) VALUES (?,?,?,1767225600000,1769904000000)`,
            params,
          );
        }
      }
      const before = await query(
        'SELECT * FROM app_config ORDER BY tenant_id, key',
      );
      const importPath = (file: string) =>
        JSON.stringify(path.join(process.cwd(), file));
      const run = `const m = await import(${importPath('src/lib/db/migrate.ts')}); await m.default.runMigrations(); console.log(JSON.stringify(true));`;
      await child(env, run);
      const after = await query(
        'SELECT * FROM app_config ORDER BY tenant_id, key',
      );
      for (let i = 0; i < before.length; i++) {
        const old = before[i];
        const expected = JSON.parse(old.value);
        if (old.key !== 'unrelated') {
          const slots =
            old.key === 'modelRoles' ? expected : expected.modelRoles;
          for (const role of ['classifier', 'piiGuard']) {
            slots[renamed(role)] = slots[role];
            delete slots[role];
          }
        }
        assert.deepEqual(JSON.parse(after[i].value), expected);
        assert.deepEqual({ ...after[i], value: old.value }, old);
        if (old.key !== 'unrelated') {
          const slots =
            old.key === 'modelRoles' ? expected : expected.modelRoles;
          for (const role of roles)
            assert.deepEqual(
              slots[renamed(role)].targets,
              savedRoles(old.tenant_id)[role].targets,
            );
        }
      }
      const resolved = await child(
        env,
        `const c = (await import(${importPath('src/lib/config/index.ts')})).default.default; await c.hydrateFromDatabase(); const r = (await import(${importPath('src/lib/models/roles.ts')})).default; console.log(JSON.stringify(r.getModelRolesConfig()));`,
      );
      for (const role of roles)
        assert.deepEqual(
          resolved[renamed(role)].targets,
          savedRoles('default')[role].targets.map(({ extra, ...target }) => target),
        );
      await write(
        `UPDATE app_config SET value = ${pg ? '$1' : '?'} WHERE key = 'modelRoles' AND tenant_id = 'tenant-b'`,
        [
          JSON.stringify({
            classifier: { targets: [{ modelKey: 'later-legacy' }] },
          }),
        ],
      );
      const once = await query(
        'SELECT * FROM app_config ORDER BY tenant_id, key',
      );
      await child(env, run);
      assert.deepEqual(
        await query('SELECT * FROM app_config ORDER BY tenant_id, key'),
        once,
      );
    } finally {
      sqlite?.close();
      await pg?.end();
      if (started)
        await exec(
          `${pgBin}/pg_ctl`,
          ['-D', path.join(dir, 'pg'), '-m', 'immediate', '-w', 'stop'],
          { env: pgEnv },
        );
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
