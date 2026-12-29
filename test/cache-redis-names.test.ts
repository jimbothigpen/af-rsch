import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Redis from 'ioredis';
import { createServer } from 'node:net';

vi.mock('../src/lib/agents/search/classifier', () => ({
  classify: async () => ({
    classification: { skipSearch: false, showCalculationWidget: false },
    standaloneFollowUp: 'Redis prefix probe',
  }),
}));
vi.mock('../src/lib/models/roles', () => ({
  resolveRoleLLM: (_role: string, llm: unknown) => llm,
  getWriterRoleForMode: () => 'writerSpeed',
}));
vi.mock('../src/lib/agents/search/digest', () => ({
  triggerAgenticDigestAsync: () => undefined,
}));

// GitHub's ubuntu-latest runner has no redis-server binary.
const redisMissing =
  (spawnSync('redis-server', ['--version']).error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

for (const configuredPrefix of [undefined, 'prefix_probe:']) {
  test.skipIf(redisMissing)(`search and research job Redis names share ${configuredPrefix ?? 'default prefix'}`, async () => {
    const savedEnv = { ...process.env };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsch-redis-'));
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const address = reservation.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
    const url = `redis://127.0.0.1:${port}`;
    const server = spawn('redis-server', [
      '--port', String(port), '--bind', '127.0.0.1',
      '--save', '', '--appendonly', 'no', '--dir', dir,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stopped = once(server, 'exit');
    let observer: Redis | undefined;
    let monitor: Redis | undefined;
    const cleanup: (() => void | Promise<void>)[] = [];
    const g = globalThis as typeof globalThis & { _afRschRedis?: Redis };
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.once('exit', (code) => reject(new Error(`redis-server exited: ${code}`)));
        server.stdout.on('data', (data: Buffer) => {
          if (data.toString().toLowerCase().includes('ready to accept connections')) resolve();
        });
      });
      for (const key of Object.keys(process.env)) {
        if (/^(REDIS_|DATABASE_|AF_RSCH_)/.test(key)) delete process.env[key];
      }
      Object.assign(process.env, {
        DATA_DIR: dir, DB_BACKEND: 'sqlite', REDIS_BACKEND: 'standalone',
        REDIS_URL: url, INFRA_CONFIG_LOCKED: 'true',
        AUTH_MODE: 'open-dev', APP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      });
      if (configuredPrefix) process.env.REDIS_KEY_PREFIX = configuredPrefix;
      const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
      getBootstrapConfig(true);
      const cache = await import('../src/lib/cache');
      const prefix = configuredPrefix ?? 'af_rsch:';
      assert.equal(cache.getRedisKeyPrefix(), prefix);
      observer = new Redis(url);
      // Its ready check (INFO) must not reach the monitor while that connects.
      await observer.ping();
      monitor = await observer.monitor();
      const channels = new Set<string>();
      const subscriptions = new Set<string>();
      monitor.on('monitor', (_time: string, args: string[]) => {
        if (['publish', 'subscribe'].includes(args[0]?.toLowerCase() ?? '')) {
          channels.add(args[1]!);
          if (args[0]?.toLowerCase() === 'subscribe') subscriptions.add(args[1]!);
        }
      });
      const { runMigrations, resetMigrationsState } = await import('../src/lib/db/migrate');
      const { closeDbConnections } = await import('../src/lib/db/client');
      cleanup.push(closeDbConnections);
      resetMigrationsState();
      await runMigrations();
      const { default: ModelRegistry } = await import('../src/lib/models/registry');
      const llm = {
        async *streamText() { yield { contentChunk: 'Prefix probe answer [1]' }; },
      };
      vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockResolvedValue([
        { id: 'probe', name: 'probe', chatModels: [{ key: 'chat' }], embeddingModels: [{ key: 'embed' }] },
      ] as never);
      vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockResolvedValue(llm as never);
      vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockResolvedValue({} as never);
      const { default: Researcher } = await import('../src/lib/agents/search/researcher');
      vi.spyOn(Researcher.prototype, 'research').mockImplementation(async () => {
        const content = await cache.cacheGetOrSet('scrape:v1:prefix-probe', 60, async () => 'Probe evidence');
        return { searchFindings: [{ content, metadata: { title: 'Probe', url: 'https://example.com/probe' } }] } as never;
      });
      const { executeSearch } = await import('../src/lib/search/executeSearch');
      const search = await executeSearch({ query: 'Prefix probe', sources: ['web'], mode: 'fast' });
      assert.equal(search.message, 'Prefix probe answer [1]');
      const events = await import('../src/lib/agents/deep/jobEvents');
      const { startAsyncResearchJob, getResearchJobSnapshot } = await import('../src/lib/agents/deep/jobRunner');
      const job = await startAsyncResearchJob({ query: 'Prefix probe', mode: 'fast' });
      cleanup.push(events.subscribeJobEvents(job.jobId, () => undefined));
      cleanup.push(events.subscribeJobControl(job.jobId, () => undefined));
      await vi.waitFor(async () => {
        assert.equal((await getResearchJobSnapshot(job.jobId))?.status, 'completed');
      }, { timeout: 10_000 });
      const completed = await getResearchJobSnapshot(job.jobId);
      assert.equal(completed?.status, 'completed');
      assert.equal(completed?.report, 'Prefix probe answer [1]');
      assert.equal(await events.publishJobControl(job.jobId, { action: 'steer', instruction: 'Probe' }), true);
      await cache.cacheSet(`${prefix}already-prefixed`, 'probe', 60);
      assert.equal(await cache.cacheGet(`${prefix}already-prefixed`), 'probe');
      assert.equal((await cache.checkRateLimit('probe', 2, 60)).allowed, true);
      const lock = await cache.acquireLockHandle('probe', 60_000);
      assert.ok(lock);
      assert.equal(await lock.release(), true);
      await cache.getRedisClient()!.ping();
      await vi.waitFor(() => {
        assert.ok(channels.has(`${prefix}job:${job.jobId}`));
        assert.ok(channels.has(`${prefix}job:${job.jobId}:control`));
        assert.ok(subscriptions.has(`${prefix}job:${job.jobId}`));
        assert.ok(subscriptions.has(`${prefix}job:${job.jobId}:control`));
        assert.ok([...channels].some((name) => name.startsWith(`${prefix}session:`)));
      });
      const keys = await observer.keys('*');
      assert.ok(keys.includes(`${prefix}scrape:v1:prefix-probe`));
      assert.ok(keys.includes(`${prefix}already-prefixed`));
      assert.ok(keys.includes(`${prefix}ratelimit:probe`));
      assert.ok(keys.includes(`${prefix}lock:probe:seq`));
      assert.ok(keys.some((name) => name.startsWith(`${prefix}session:`)));
      for (const name of [...keys, ...channels]) {
        assert.ok(name.startsWith(prefix), `Unprefixed Redis name: ${name}`);
        assert.ok(!name.startsWith(`${prefix}${prefix}`), `Double Redis prefix: ${name}`);
      }
      await cache.cacheDel(`${prefix}already-prefixed`);
      assert.equal(await observer.exists(`${prefix}already-prefixed`), 0);
    } finally {
      for (const fn of cleanup.reverse()) await fn();
      vi.restoreAllMocks();
      g._afRschRedis?.disconnect();
      delete g._afRschRedis;
      monitor?.disconnect();
      observer?.disconnect();
      server.kill('SIGTERM');
      await stopped;
      process.env = savedEnv;
      const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
      getBootstrapConfig(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
