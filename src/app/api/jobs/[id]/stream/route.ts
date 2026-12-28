import { NextRequest } from 'next/server';
import { createSseResponse } from '@agent-fabric/core/agent';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getActorOwnerSubject } from '@/lib/rag/service';
import dbRepo from '@/lib/db/repository';
import { createSseChannel } from '@/lib/agui';
import {
  getResearchJobSnapshot,
  subscribeJobEvents,
} from '@/lib/agents/deep';

export const dynamic = 'force-dynamic';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!id) {
    return Response.json({ error: 'Job ID required' }, { status: 400 });
  }

  const job = await dbRepo.getResearchJob(id);
  if (!job) {
    return Response.json({ error: 'Research job not found' }, { status: 404 });
  }

  const callerTenantId = normalizeTenantId(auth.actor.tenantId);
  const callerSubject = getActorOwnerSubject(auth.actor);
  const callerRole = auth.actor.role;
  const jobTenantId = normalizeTenantId(job.tenantId);

  if (
    jobTenantId !== callerTenantId ||
    (callerRole !== 'admin' && (!callerSubject || job.userId !== callerSubject))
  ) {
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }

  const snapshot = await getResearchJobSnapshot(id);
  let unsubscribe = () => {};
  const channel = createSseChannel(() => unsubscribe());

  const sendSse = (event: string, data: unknown) => {
    channel.send({ event, data: JSON.stringify(data) });
  };

  sendSse('snapshot', snapshot);

  if (!snapshot || TERMINAL_STATUSES.has(snapshot.status)) {
    sendSse('done', { jobId: id, status: snapshot?.status || 'unknown' });
    channel.close();
  } else {
    unsubscribe = subscribeJobEvents(id, (env) => {
      sendSse(env.type, env);
      if (
        env.type === 'completed' ||
        env.type === 'failed' ||
        env.type === 'cancelled'
      ) {
        sendSse('done', { jobId: id, status: env.type });
        unsubscribe();
        channel.close();
      }
    });
  }

  return createSseResponse(channel.events, { signal: req.signal });
}
