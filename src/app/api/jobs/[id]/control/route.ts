import { NextRequest, NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import z from 'zod';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import dbRepo from '@/lib/db/repository';
import { dispatchJobControl, getActiveJob } from '@/lib/agents/deep/jobControl';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

const controlSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve_plan'),
    editedPlan: z
      .object({
        title: z.string(),
        steps: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            specialist: z
              .enum([
                'web_researcher',
                'academic_analyst',
                'kb_and_mcp',
                'fact_verifier',
              ])
              .optional(),
            status: z
              .enum(['pending', 'running', 'completed', 'skipped', 'failed'])
              .default('pending'),
            note: z.string().optional(),
          }),
        ),
      })
      .optional(),
  }),
  z.object({
    action: z.literal('cancel'),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('cancel_subagent'),
    subagentId: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('retry_subagent'),
    subagentId: z.string().min(1),
  }),
  z.object({
    action: z.literal('steer'),
    instruction: z.string().min(1).max(2000),
  }),
]);

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const active = getActiveJob(id);
  const jobRecord = await dbRepo.getResearchJob(id).catch(() => null);

  if (!active && !jobRecord) {
    return apiError(404, 'not_found', 'Research job not found');
  }

  const ownerId = active?.createdBy ?? active?.userId ?? jobRecord?.createdBy ?? null;
  const ownerTenantId = normalizeTenantId(active?.tenantId ?? jobRecord?.tenantId);
  const callerTenantId = normalizeTenantId(auth.user?.tenantId);
  const callerUserId = auth.user?.id ?? null;
  const callerRole = auth.openDev ? 'admin' : auth.user?.role;

  if (
    ownerTenantId !== callerTenantId ||
    (callerRole !== 'admin' && (!callerUserId || ownerId !== callerUserId))
  ) {
    return apiError(403, 'forbidden', 'Access to this research job is denied');
  }

  const parsedJson = await parseJsonBody<unknown>(req);
  if (!parsedJson.ok) return parsedJson.response;

  const parsed = controlSchema.safeParse(parsedJson.data);
  if (!parsed.success) {
    return apiError(400, 'invalid_request', 'Invalid control payload');
  }
  const body = parsed.data;

  if (
    !active &&
    jobRecord &&
    ['completed', 'failed', 'cancelled'].includes(jobRecord.status)
  ) {
    return apiError(409, 'conflict', 'Job is no longer actively running');
  }

  const JOB_CONTROL_AUDIT_ACTIONS: Record<typeof body.action, string> = {
    approve_plan: 'research_job.approve',
    cancel: 'research_job.revoke',
    cancel_subagent: 'research_subagent.revoke',
    retry_subagent: 'research_subagent.run',
    steer: 'research_job.update',
  };

  const res = await dispatchJobControl(id, body);
  logAuditEvent({
    actor: auth.user?.id ?? null,
    authMethod: auth.openDev
      ? 'open_dev'
      : auth.oidcEnabled
        ? 'oidc_session'
        : 'local',
    resource: '/api/jobs/[id]/control',
    action: JOB_CONTROL_AUDIT_ACTIONS[body.action],
    summary: `Dispatched "${body.action}" on job "${id}"`,
    outcome: res.ok ? 'success' : 'failure',
    tenantId: callerTenantId,
  });
  if (!res.ok) {
    return apiError(400, 'invalid_request', res.error ?? 'Control action failed');
  }
  return NextResponse.json({ ...res, action: body.action });
}
