import { NextRequest, NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getActorOwnerSubject, SYSTEM_ADMIN_ACTOR } from '@/lib/rag/service';
import dbRepo from '@/lib/db/repository';
import { errorFields, logger } from '@/lib/logger';
import { BRIEF_FILE, RUN_FILE_KIND } from '@/lib/agents/deep/runFiles';

export const dynamic = 'force-dynamic';

function loadFailed(err: unknown) {
  logger.error('Failed to load a research run file', errorFields(err));
  return apiError(500, 'internal_error', 'Failed to load the run file');
}

/** Owner-only: unlike the other job routes, admins get no access. */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  let job: Awaited<ReturnType<typeof dbRepo.getResearchJob>>;
  try {
    job = await dbRepo.getResearchJob(id);
  } catch (err) {
    return loadFailed(err);
  }
  if (!job) {
    return apiError(404, 'not_found', 'Research job not found');
  }

  const caller = getActorOwnerSubject(auth.actor);
  // Without sign-in (open dev) there are no users, so ownerless jobs are the operator's.
  const owns = job.createdBy
    ? job.createdBy === caller
    : auth.actor === SYSTEM_ADMIN_ACTOR;
  if (
    !owns ||
    normalizeTenantId(job.tenantId) !== normalizeTenantId(auth.actor.tenantId)
  ) {
    return apiError(403, 'forbidden', 'Access to this research job is denied');
  }

  let artifacts: Awaited<ReturnType<typeof dbRepo.listResearchJobArtifacts>>;
  try {
    artifacts = await dbRepo.listResearchJobArtifacts(id);
  } catch (err) {
    return loadFailed(err);
  }
  const file = artifacts.find(
    (a) => a.kind === RUN_FILE_KIND && a.key === BRIEF_FILE,
  );
  if (!file?.contentText) {
    return apiError(404, 'not_found', 'This research job has no run file');
  }

  return new NextResponse(file.contentText, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${BRIEF_FILE}"`,
      'cache-control': 'no-store',
    },
  });
}
