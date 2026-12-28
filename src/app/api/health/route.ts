import { createHealthHandler, json, resolveVersion } from '@agent-fabric/core/ops';

export const dynamic = 'force-dynamic';

/**
 * Image / git revision reported by `/api/health`. Resolved from the first
 * build-time env var set: `APP_REVISION`, then `GIT_SHA`, then `COMMIT_SHA`.
 */
function resolveAppRevision(): string {
  return (
    process.env.APP_REVISION?.trim() ||
    process.env.GIT_SHA?.trim() ||
    process.env.COMMIT_SHA?.trim() ||
    ''
  );
}

export const GET = async (): Promise<Response> => {
  const { version, build } = resolveVersion();
  const revision = resolveAppRevision();
  const res = createHealthHandler({
    service: 'af-rsch',
    version,
    build,
    commit: revision || undefined,
  })();
  const body = (await res.json()) as Record<string, unknown>;
  return json({ ...body, revision }, res.status);
};
