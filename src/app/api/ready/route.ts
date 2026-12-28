import { assertRschHaTopology } from '@/lib/db/client';
import { dbRepo } from '@/lib/db';
import { checkRedisHealth, isRedisEnabled } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { getSearxngURL } from '@/lib/config/serverRegistry';
import { assertProductionSecrets } from '@/lib/config/secrets';
import { safeFetchService } from '@/lib/utils/urlSecurity';

export const dynamic = 'force-dynamic';

type CheckStatus = 'ok' | 'degraded' | 'not_configured' | 'error';

interface CheckResult {
  status: CheckStatus;
  durationMs: number;
  /** Short machine-readable reason (never raw dependency error text). */
  code?: string;
}

const CHECK_TIMEOUT_MS = 5000;

/**
 * Maps a dependency failure to a short, non-sensitive code. Raw error text can
 * contain hostnames, IPs, or credentials-adjacent detail, and `/api/ready` is
 * unauthenticated.
 */
function shortCode(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'HaTopologyError') {
      return 'ha_topology_invalid';
    }
    if (err.name === 'AbortError' || /timed out/i.test(err.message)) {
      return 'timeout';
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)) {
      return code.toLowerCase();
    }
    if (/unauthori[sz]ed|forbidden|auth/i.test(err.message)) return 'unauthorized';
    if (/dns|resolve|getaddrinfo/i.test(err.message)) return 'dns_failure';
    if (/refused|ECONNREFUSED/i.test(err.message)) return 'connection_refused';
  }
  return 'unavailable';
}

async function withTimeout(promise: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${CHECK_TIMEOUT_MS}ms`)),
          CHECK_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Runs a check. `required` failures report `error` (503); optional failures
 * report `degraded` (still 200) with a short code.
 */
async function runCheck(
  check: () => unknown | Promise<unknown>,
  required: boolean,
): Promise<CheckResult> {
  const startedAt = Date.now();
  try {
    await withTimeout(Promise.resolve().then(check));
    return { status: 'ok', durationMs: Date.now() - startedAt };
  } catch (err) {
    return {
      status: required ? 'error' : 'degraded',
      durationMs: Date.now() - startedAt,
      code: shortCode(err),
    };
  }
}

// The database check is required: a failure answers 503.
const checkDatabase = async () => {
  const health = await dbRepo.healthCheck();
  if (!health.ok) {
    throw new Error(health.error || 'database unhealthy');
  }
};

// Optional dependencies degrade rather than fail readiness.
const checkRedis = async () => {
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

/**
 * Readiness payload for af-rsch.
 *
 * Shaped like `@agent-fabric/core/ops` `createReadyHandler`, with two
 * differences: optional dependencies report `degraded` (with a short code)
 * instead of `ok` when they are configured but unreachable, and an
 * unconfigured optional dependency reports `not_configured`. Only a required
 * (`error`) failure makes the endpoint answer 503; `degraded` and
 * `not_configured` stay 200.
 */
export const GET = async () => {
  const searxngConfigured = Boolean(getSearxngURL());
  const redisConfigured = isRedisEnabled();

  const [secrets, ha, database, redis, storage, searxng] = await Promise.all([
    runCheck(checkSecrets, true),
    runCheck(checkHaTopology, true),
    runCheck(checkDatabase, true),
    redisConfigured
      ? runCheck(checkRedis, false)
      : Promise.resolve<CheckResult>({ status: 'not_configured', durationMs: 0 }),
    runCheck(checkStorage, false),
    searxngConfigured
      ? runCheck(checkSearxng, false)
      : Promise.resolve<CheckResult>({ status: 'not_configured', durationMs: 0 }),
  ]);

  const checks: Record<string, CheckResult> = {
    secrets,
    ha,
    database,
    redis,
    storage,
    searxng,
  };
  const ready = Object.values(checks).every((c) => c.status !== 'error');

  return Response.json(
    {
      status: ready ? 'ready' : 'not_ready',
      service: 'af-rsch',
      checks,
      timestamp: new Date().toISOString(),
    },
    {
      status: ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
};