import { NextRequest } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { createSseResponse, type SseEvent } from '@agent-fabric/core/agent';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getActorOwnerSubject } from '@/lib/rag/service';
import dbRepo from '@/lib/db/repository';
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
    (callerRole !== 'admin' &&
      (!callerSubject || job.createdBy !== callerSubject))
  ) {
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }

  const snapshot = await getResearchJobSnapshot(id);
  let controller: ReadableStreamDefaultController<SseEvent>;
  let closed = false;
  let unsub = () => {};
  const stream = new ReadableStream<SseEvent>({
    start(value) { controller = value; },
  });
  const cleanup = () => {
    if (closed) return;
    closed = true;
    unsub();
    controller.close();
  };

  const sendSse = (event: string, data: unknown) => {
    if (closed) return;
    controller.enqueue({ event, data: JSON.stringify(data) });
  };

  sendSse('snapshot', snapshot);

  if (!snapshot || TERMINAL_STATUSES.has(snapshot.status)) {
    sendSse('done', { jobId: id, status: snapshot?.status || 'unknown' });
    cleanup();
  } else {
    unsub = subscribeJobEvents(id, (env) => {
      if (closed) return;
      sendSse(env.type, env);
      if (
        env.type === 'completed' ||
        env.type === 'failed' ||
        env.type === 'cancelled'
      ) {
        sendSse('done', { jobId: id, status: env.type });
        cleanup();
      }
    });
  }

  const reader = stream.getReader();
  return createSseResponse({
    [Symbol.asyncIterator]() {
      return {
        next: () => reader.read(),
        return: async () => {
          cleanup();
          await reader.cancel();
          return { done: true as const, value: undefined };
        },
      };
    },
  }, {
    signal: req.signal,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
