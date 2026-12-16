import packageJson from '../../../../package.json';

export const dynamic = 'force-dynamic';

/**
 * App version reported by `/api/health`. `APP_VERSION` (build-time env) wins;
 * otherwise the value bundled from `package.json`.
 */
function resolveAppVersion(): string {
  const configured = process.env.APP_VERSION?.trim();
  return configured || packageJson.version;
}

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

export const GET = () => {
  const body = JSON.stringify({
    status: 'ok',
    service: 'af-rsch',
    version: resolveAppVersion(),
    revision: resolveAppRevision(),
    uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
    timestamp: new Date().toISOString(),
  });

  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
};
