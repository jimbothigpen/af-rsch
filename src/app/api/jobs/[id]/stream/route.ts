import { NextRequest } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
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
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const encoder = new TextEncoder();

  const sendSse = (event: string, data: unknown) => {
    writer
      .write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      .catch(() => undefined);
  };

  sendSse('snapshot', snapshot);

  if (!snapshot || TERMINAL_STATUSES.has(snapshot.status)) {
    sendSse('done', { jobId: id, status: snapshot?.status || 'unknown' });
    writer.close().catch(() => undefined);
  } else {
    let closed = false;
    const heartbeat = setInterval(() => {
      if (!closed) {
        writer.write(encoder.encode(': keepalive\n\n')).catch(() => undefined);
      }
    }, 15_000);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsub();
      writer.close().catch(() => undefined);
    };

    const unsub = subscribeJobEvents(id, (env) => {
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

    req.signal.addEventListener('abort', cleanup, { once: true });
  }

  return new Response(stream.readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
