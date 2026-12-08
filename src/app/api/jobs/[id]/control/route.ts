import { NextRequest, NextResponse } from 'next/server';
import z from 'zod';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import dbRepo from '@/lib/db/repository';
import { dispatchJobControl, getActiveJob } from '@/lib/agents/deep/jobControl';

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
    return NextResponse.json({ error: 'Research job not found' }, { status: 404 });
  }

  const ownerId = active?.userId ?? jobRecord?.userId ?? null;
  if (
    auth.user?.id &&
    ownerId &&
    ownerId !== auth.user.id &&
    auth.user.role !== 'admin'
  ) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  let body: z.infer<typeof controlSchema>;
  try {
    const raw = await req.json();
    const parsed = controlSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid control payload', issues: parsed.error.issues },
        { status: 400 },
      );
    }
    body = parsed.data;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!active && !jobRecord) {
    return NextResponse.json({ error: 'Research job not found' }, { status: 404 });
  }

  if (
    !active &&
    jobRecord &&
    ['completed', 'failed', 'cancelled'].includes(jobRecord.status)
  ) {
    return NextResponse.json(
      { error: 'Job is no longer actively running' },
      { status: 409 },
    );
  }

  const res = await dispatchJobControl(id, body);
  return NextResponse.json(
    { ...res, action: body.action },
    { status: res.ok ? 200 : 400 },
  );
}
