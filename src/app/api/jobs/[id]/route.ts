import { NextRequest, NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { requireAuth } from '@/lib/auth/session';
import dbRepo from '@/lib/db/repository';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!id) {
    return NextResponse.json({ error: 'Job ID required' }, { status: 400 });
  }

  const job = await dbRepo.getResearchJob(id);
  if (!job) {
    return NextResponse.json({ error: 'Research job not found' }, { status: 404 });
  }

  const callerTenantId = normalizeTenantId(auth.user?.tenantId);
  const callerUserId = auth.user?.id ?? null;
  const callerRole = auth.openDev ? 'admin' : auth.user?.role;
  const jobTenantId = normalizeTenantId(job.tenantId);

  if (
    jobTenantId !== callerTenantId ||
    (callerRole !== 'admin' && (!callerUserId || job.createdBy !== callerUserId))
  ) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  const [subagents, artifacts] = await Promise.all([
    dbRepo.listResearchJobSubagents(id),
    dbRepo.listResearchJobArtifacts(id),
  ]);

  return NextResponse.json({
    job,
    subagents,
    artifacts: artifacts.map((a) => ({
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
