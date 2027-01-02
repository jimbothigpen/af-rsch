import { NextRequest, NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { requireAuth } from '@/lib/auth/session';
import dbRepo from '@/lib/db/repository';
import { RUN_FILE_KIND } from '@/lib/agents/deep/runFiles';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!id) {
    return apiError(400, 'invalid_request', 'Job ID required');
  }

  const job = await dbRepo.getResearchJob(id);
  if (!job) {
    return apiError(404, 'not_found', 'Research job not found');
  }

  const callerTenantId = normalizeTenantId(auth.user?.tenantId);
  const callerUserId = auth.user?.id ?? null;
  const callerRole = auth.openDev ? 'admin' : auth.user?.role;
  const jobTenantId = normalizeTenantId(job.tenantId);

  if (
    jobTenantId !== callerTenantId ||
    (callerRole !== 'admin' && (!callerUserId || job.createdBy !== callerUserId))
  ) {
    return apiError(403, 'forbidden', 'Access to this research job is denied');
  }

  const [subagents, artifacts] = await Promise.all([
    dbRepo.listResearchJobSubagents(id),
    dbRepo.listResearchJobArtifacts(id),
  ]);

  return NextResponse.json({
    job: { ...job, error: job.error ? 'Research job failed' : null },
    subagents: subagents.map((subagent) => ({
      ...subagent,
      error: subagent.error ? 'Subagent failed' : null,
    })),
    // Run files are for the owner alone, through their own download.
    artifacts: artifacts.filter((a) => a.kind !== RUN_FILE_KIND).map((a) => ({
      id: a.id,
      key: a.key,
      kind: a.kind,
      createdBy: a.createdBy,
      createdAt: a.createdAt,
      hasBlob: Boolean(a.s3Key),
      preview: (a.contentText || '').slice(0, 300),
    })),
  });
}
