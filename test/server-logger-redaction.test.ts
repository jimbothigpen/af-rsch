import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import ts from 'typescript';

afterEach(() => {
  vi.restoreAllMocks();
});

const NAMED_FILES = [
  'src/lib/audit/logger.ts',
  'src/lib/auth/config.ts',
  'src/lib/auth/local.ts',
  'src/lib/auth/session.ts',
  'src/lib/cache/index.ts',
  'src/lib/cache/redis.ts',
  'src/lib/config/bootstrap.ts',
  'src/lib/config/index.ts',
  'src/lib/db/client.ts',
  'src/lib/db/migrate.ts',
  'src/lib/db/repository.ts',
  'src/lib/session.ts',
  'src/lib/uploads/manager.ts',
  'src/lib/uploads/store.ts',
];

function captureLoggerLines(): {
  lines: string[];
  consoleCalls: string[];
} {
  const lines: string[] = [];
  const consoleCalls: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    for (const part of text.split('\n')) {
      if (part.trim().length > 0) lines.push(part);
    }
    return true;
  });
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push(`${method}: ${args.map(String).join(' ')}`);
    });
  }
  return { lines, consoleCalls };
}

function parseJsonLines(lines: string[]): Record<string, unknown>[] {
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Failed to resolve ephemeral port'));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findConsoleCallsInTs(sourceText: string, filePath: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'console' &&
      ['log', 'warn', 'error', 'info', 'debug'].includes(node.name.text)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`line ${line + 1}: console.${node.name.text}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

test('failed database connection writes one JSON line without address and password', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-db-log-'));
  const port = await getUnusedPort();
  const secretHost = '127.0.0.1';
  const secretUser = 'secret_pg_user';
  const secretPass = 'super_secret_pg_password_991';
  const secretDb = 'secret_pg_db';
  const dsn = [
    'postgres://',
    `${secretUser}:${secretPass}`,
    `@${secretHost}:${port}/${secretDb}?sslmode=disable`,
  ].join('');

  const savedEnv = { ...process.env };
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'postgres';
  process.env.DATABASE_URL = dsn;
  delete process.env.DB_SSL;

  try {
    const { closeDbConnections, connectDb } = await import('../src/lib/db/client');
    await closeDbConnections();
    const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
    getBootstrapConfig(true);

    const { lines, consoleCalls } = captureLoggerLines();

    const client = await connectDb();
    assert.equal(client.backend, 'postgres');
    const driverErr = Object.assign(
      new Error(`connect ECONNREFUSED ${secretHost}:${port} (${dsn})`),
      { code: 'ECONNREFUSED' },
    );
    client.pool.emit('error', driverErr);

    assert.deepEqual(consoleCalls, [], 'expected no console.* calls on failed DB connection');
    const parsed = parseJsonLines(lines);
    const errorLines = parsed.filter((r) => r.level === 'error');
    assert.equal(errorLines.length, 1, `expected one JSON error line, got: ${JSON.stringify(lines)}`);

    const entry = errorLines[0];
    assert.ok(entry);
    assert.equal(entry.service, 'af-rsch');
    assert.ok(typeof entry.errorKind === 'string' && entry.errorKind.length > 0);
    assert.equal(entry.errorCode, 'ECONNREFUSED');

    const serialized = JSON.stringify(entry);
    assert.ok(!serialized.includes(secretHost), 'log line must not contain DB host/address');
    assert.ok(!serialized.includes(String(port)), 'log line must not contain DB port');
    assert.ok(!serialized.includes(secretPass), 'log line must not contain DB password');
    assert.ok(!serialized.includes(secretUser), 'log line must not contain DB username');
  } finally {
    const { closeDbConnections } = await import('../src/lib/db/client');
    await closeDbConnections().catch(() => undefined);
    process.env = savedEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('named src/lib files contain no console.* calls', () => {
  const repoRoot = path.resolve(__dirname, '..');
  for (const relPath of NAMED_FILES) {
    const fullPath = path.join(repoRoot, relPath);
    const content = fs.readFileSync(fullPath, 'utf8');
    const hits = findConsoleCallsInTs(content, fullPath);
    assert.deepEqual(hits, [], `${relPath} must not contain console.* calls`);
  }
});
