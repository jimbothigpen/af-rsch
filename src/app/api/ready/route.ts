import { NextResponse } from 'next/server';
import { dbRepo } from '@/lib/db';
import { checkRedisHealth } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { getSearxngURL } from '@/lib/config/serverRegistry';

export const dynamic = 'force-dynamic';

type CheckResult = {
  status: 'ok' | 'degraded' | 'error' | 'skipped';
  backend?: string;
  latencyMs?: number;
  details?: Record<string, unknown>;
  message?: string;
};

export const GET = async () => {
  const checks: Record<string, CheckResult> = {};
  let ready = true;

  // 1. Database check (required for readiness)
  const dbHealth = await dbRepo.healthCheck();
  if (!dbHealth.ok) {
    ready = false;
  }
  checks.database = {
    status: dbHealth.ok ? 'ok' : 'error',
    backend: dbHealth.backend,
    latencyMs: dbHealth.latencyMs,
    ...(dbHealth.version || dbHealth.pgvectorVersion !== undefined
      ? {
          details: {
            version: dbHealth.version,
            ...(dbHealth.pgvectorVersion !== undefined
              ? { pgvector: dbHealth.pgvectorVersion }
              : {}),
          },
        }
      : {}),
    ...(dbHealth.error ? { message: dbHealth.error } : {}),
  };

  // 2. Redis check (fail-open optional: degraded, does not block readiness)
  const redisHealth = await checkRedisHealth();
  checks.redis = {
    status:
      redisHealth.backend === 'memory'
        ? 'skipped'
        : redisHealth.ok
          ? 'ok'
          : 'degraded',
    backend: redisHealth.backend,
    latencyMs: redisHealth.latencyMs,
    ...(redisHealth.masterName
      ? { details: { masterName: redisHealth.masterName } }
      : {}),
    ...(redisHealth.error ? { message: redisHealth.error } : {}),
  };

  // 3. Blob / S3 storage check (fail-open optional)
  const blobHealth = await getBlobStorage().healthCheck();
  checks.storage = {
    status:
      blobHealth.backend === 'local'
        ? 'ok'
        : blobHealth.ok
          ? 'ok'
          : 'degraded',
    backend: blobHealth.backend,
    latencyMs: blobHealth.latencyMs,
    ...(blobHealth.bucket
      ? { details: { bucket: blobHealth.bucket, endpoint: blobHealth.endpoint } }
      : {}),
    ...(blobHealth.error ? { message: blobHealth.error } : {}),
  };

  // 4. SearXNG check (optional/degraded if configured but unreachable)
  const searxngUrl = getSearxngURL();
  if (!searxngUrl) {
    checks.searxng = {
      status: 'skipped',
      message: 'SEARXNG_API_URL not configured',
    };
  } else {
    const sxStart = Date.now();
    try {
      const target = searxngUrl.replace(/\/+$/, '');
      const res = await fetch(`${target}/healthz`, {
        method: 'GET',
        signal: AbortSignal.timeout(3000),
      }).catch(() =>
        fetch(`${target}/`, {
          method: 'HEAD',
          signal: AbortSignal.timeout(3000),
        }),
      );
      checks.searxng = {
        status: res.ok ? 'ok' : 'degraded',
        latencyMs: Date.now() - sxStart,
        ...(res.ok ? {} : { message: `HTTP ${res.status}` }),
      };
    } catch (err) {
      checks.searxng = {
        status: 'degraded',
        latencyMs: Date.now() - sxStart,
        message: err instanceof Error ? err.message : 'SearXNG unreachable',
      };
    }
  }

  return NextResponse.json(
    {
      status: ready ? 'ready' : 'not_ready',
      checks,
      timestamp: new Date().toISOString(),
    },
    { status: ready ? 200 : 503 },
  );
};
