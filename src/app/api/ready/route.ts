import { dbRepo } from '@/lib/db';
import { checkRedisHealth } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { getSearxngURL } from '@/lib/config/serverRegistry';

export const dynamic = 'force-dynamic';

type CheckStatus = 'ok' | 'error' | 'not_configured';

interface CheckResult {
  status: CheckStatus;
  durationMs: number;
  error?: string;
}

const CHECK_TIMEOUT_MS = 5000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

async function runCheck(
  check: () => unknown | Promise<unknown>,
): Promise<CheckResult> {
  const startedAt = Date.now();
  try {
    await withTimeout(Promise.resolve().then(check));
    return { status: 'ok', durationMs: Date.now() - startedAt };
  } catch (err) {
    return {
      status: 'error',
      durationMs: Date.now() - startedAt,
      error: errorMessage(err),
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

// Optional dependencies fail open: they never throw, so a degraded Redis or
// blob store does not turn a healthy 200 into a 503.
const checkRedis = async () => {
  await checkRedisHealth().catch(() => undefined);
};

const checkStorage = async () => {
  await getBlobStorage()
    .healthCheck()
    .catch(() => undefined);
};

const checkSearxng = async () => {
  const searxngUrl = getSearxngURL();
  if (!searxngUrl) return;
  const target = searxngUrl.replace(/\/+$/, '');
  await fetch(`${target}/healthz`, {
    method: 'GET',
    signal: AbortSignal.timeout(3000),
  })
    .catch(() =>
      fetch(`${target}/`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(3000),
      }),
    )
    .catch(() => undefined);
};

/**
 * Readiness payload for af-rsch.
 *
 * Shaped like `@agent-fabric/core/ops` `createReadyHandler`, with one addition:
 * an unconfigured optional dependency reports `not_configured` instead of a
 * misleading `ok`. `not_configured` never fails readiness; only `error` does.
 */
export const GET = async () => {
  const searxngConfigured = Boolean(getSearxngURL());

  const [database, redis, storage, searxng] = await Promise.all([
    runCheck(checkDatabase),
    runCheck(checkRedis),
    runCheck(checkStorage),
    searxngConfigured
      ? runCheck(checkSearxng)
      : Promise.resolve<CheckResult>({ status: 'not_configured', durationMs: 0 }),
  ]);

  const checks: Record<string, CheckResult> = {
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
