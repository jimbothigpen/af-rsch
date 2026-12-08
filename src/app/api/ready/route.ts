import { createReadyHandler } from '@agent-fabric/core/ops';
import { dbRepo } from '@/lib/db';
import { checkRedisHealth } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { getSearxngURL } from '@/lib/config/serverRegistry';

export const dynamic = 'force-dynamic';

// The database check is required: a failure throws and the handler answers 503.
const checkDatabase = async () => {
const health = await dbRepo.healthCheck();
if (!health.ok) {
throw new Error(health.error || 'database unhealthy');
}
};

// Optional dependencies fail open: they never throw, so a degraded Redis,
// blob store, or SearXNG does not turn a healthy 200 into a 503.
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

export const GET = createReadyHandler({
service: 'af-rsch',
checks: [
{ name: 'database', check: checkDatabase },
{ name: 'redis', check: checkRedis },
{ name: 'storage', check: checkStorage },
{ name: 'searxng', check: checkSearxng },
],
});
