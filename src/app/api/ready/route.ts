import { createReadyHandler } from '@agent-fabric/core/ops';
import { assertRschHaTopology } from '@/lib/db/client';
import { dbRepo } from '@/lib/db';
import { runMigrations } from '@/lib/db/migrate';
import { checkRedisHealth, isRedisEnabled } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { getSearxngURL } from '@/lib/config/serverRegistry';
import { assertProductionSecrets } from '@/lib/config/secrets';
import { safeFetchService } from '@/lib/utils/urlSecurity';

export const dynamic = 'force-dynamic';

const checkDatabase = async () => {
  const health = await dbRepo.healthCheck();
  if (!health.ok) {
    throw new Error(health.error || 'database unhealthy');
  }
};

const checkMigrations = async () => {
  await runMigrations();
};

const checkRedis = async () => {
  if (!isRedisEnabled()) return;
  const health = await checkRedisHealth();
  if (!health.ok) {
    throw new Error(health.error || 'redis unhealthy');
  }
};

const checkStorage = async () => {
  const health = await getBlobStorage().healthCheck();
  if (!health.ok) {
    throw new Error(health.error || 'storage unhealthy');
  }
};

const checkSecrets = () => {
  assertProductionSecrets();
};

const checkHaTopology = () => {
  assertRschHaTopology();
};

const checkSearxng = async () => {
  const searxngUrl = getSearxngURL();
  if (!searxngUrl) return;
  const target = searxngUrl.replace(/\/+$/, '');
  const res = await safeFetchService(`${target}/healthz`, {
    method: 'GET',
    timeoutMs: 3000,
  }).catch(() =>
    safeFetchService(`${target}/`, {
      method: 'HEAD',
      timeoutMs: 3000,
    }),
  );
  if (!res.ok) {
    throw new Error(`searxng HTTP ${res.status}`);
  }
};

const readyHandler = createReadyHandler({
  service: 'af-rsch',
  checks: [
    { name: 'secrets', check: checkSecrets, critical: true },
    { name: 'ha', check: checkHaTopology, critical: true },
    { name: 'database', check: checkDatabase, critical: true },
    { name: 'migrations', check: checkMigrations, critical: true },
    { name: 'redis', check: checkRedis, critical: false },
    { name: 'storage', check: checkStorage, critical: false },
    { name: 'searxng', check: checkSearxng, critical: false },
  ],
});

export const GET = (): Promise<Response> => readyHandler();