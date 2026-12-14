import { NextRequest, NextResponse } from 'next/server';
import { Pool } from 'pg';
import {
  BootstrapPostgresConfig,
  BootstrapRedisConfig,
  BootstrapS3Config,
  getBootstrapConfig,
} from '@/lib/config/bootstrap';
import { mergeRedactedConfig } from '@/lib/config/secrets';
import { createPgPoolConfig } from '@/lib/db/client';
import { testRedisConfig } from '@/lib/cache';
import { testS3Config } from '@/lib/storage';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

type TestBody = {
  target: 'postgres' | 'redis' | 's3';
  config?: Record<string, any>;
};

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<TestBody>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const current = getBootstrapConfig();

    if (body.target === 'postgres') {
      const merged = mergeRedactedConfig(current.postgres, {
        ...current.postgres,
        ...(body.config || {}),
      }) as BootstrapPostgresConfig;

      const start = Date.now();
      const pool = new Pool(createPgPoolConfig(merged, false));
      try {
        const verRes = await pool.query('SELECT version() AS version');
        const extRes = await pool.query(
          "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pg_trgm')",
        );
        const extensions = Object.fromEntries(
          extRes.rows.map((r) => [r.extname, r.extversion]),
        );
        return NextResponse.json({
          ok: true,
          latencyMs: Date.now() - start,
          version: verRes.rows[0]?.version,
          extensions,
        });
      } catch (err) {
        return NextResponse.json(
          {
            ok: false,
            latencyMs: Date.now() - start,
            error: err instanceof Error ? err.message : String(err),
          },
          { status: 200 },
        );
      } finally {
        await pool.end().catch(() => undefined);
      }
    }

    if (body.target === 'redis') {
      const merged = mergeRedactedConfig(current.redis, {
        ...current.redis,
        ...(body.config || {}),
      }) as BootstrapRedisConfig;

      const result = await testRedisConfig(merged);
      return NextResponse.json(result, { status: 200 });
    }

    if (body.target === 's3') {
      const merged = mergeRedactedConfig(current.s3, {
        ...current.s3,
        ...(body.config || {}),
      }) as BootstrapS3Config;

      const result = await testS3Config({ ...merged, enabled: true });
      return NextResponse.json(result, { status: 200 });
    }

    return NextResponse.json(
      { message: 'Invalid target. Expected "postgres", "redis", or "s3".' },
      { status: 400 },
    );
  } catch (err) {
    console.error('Error testing infrastructure connection:', err);
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Connection test failed',
      },
      { status: 500 },
    );
  }
};
