import { createHealthHandler, json, resolveVersion } from '@agent-fabric/core/ops';

export const dynamic = 'force-dynamic';

export const GET = async (): Promise<Response> => {
  const { version, build, commit } = resolveVersion();
  const revision = commit === 'unknown' ? '' : commit;
  const res = createHealthHandler({
    service: 'af-rsch',
    version,
    build,
    commit: revision || undefined,
  })();
  const body = (await res.json()) as Record<string, unknown>;
  return json({ ...body, revision }, res.status);
};
