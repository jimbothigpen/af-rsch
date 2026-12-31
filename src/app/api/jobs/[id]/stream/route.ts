import { NextRequest } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { createSseStreamResponse } from '@/lib/utils/stream';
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
  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!id) {
    return apiError(400, 'invalid_request', 'Job ID required');
  }

  const job = await dbRepo.getResearchJob(id);
  if (!job) {
    return apiError(404, 'not_found', 'Research job not found');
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
    return apiError(403, 'forbidden', 'Access to this research job is denied');
  }

  const snapshot = await getResearchJobSnapshot(id);
  return createSseStreamResponse(
    (stream) => {
      const sendSse = (event: string, data: unknown) => {
        stream.send({ event, data: JSON.stringify(data) });
      };

      sendSse('snapshot', snapshot);

      if (!snapshot || TERMINAL_STATUSES.has(snapshot.status)) {
        sendSse('done', { jobId: id, status: snapshot?.status || 'unknown' });
        stream.close();
        return;
      }

      return subscribeJobEvents(id, (env) => {
        if (stream.closed) return;
        const maskSubagents = (value: unknown): unknown =>
          Array.isArray(value)
            ? value.map((subagent) => {
                if (!subagent || typeof subagent !== 'object') return subagent;
                return {
                  ...subagent,
                  ...(subagent.error && subagent.status !== 'cancelled'
                    ? { error: 'Subagent failed' }
                    : {}),
                };
              })
            : value;
        const data = { ...env.data };
        if (env.type === 'failed' && data.error) data.error = 'Research job failed';
        if (env.type === 'subagent') data.subagents = maskSubagents(data.subagents);
        if (env.type === 'ui_block' && data.block?.data?.kind === 'subagent_board') {
          data.block = {
            ...data.block,
            data: {
              ...data.block.data,
              subagents: maskSubagents(data.block.data.subagents),
            },
          };
        }
        sendSse(env.type, { ...env, data });
        if (
          env.type === 'completed' ||
          env.type === 'failed' ||
          env.type === 'cancelled'
        ) {
          sendSse('done', { jobId: id, status: env.type });
          stream.close();
        }
      });
    },
    {
      signal: req.signal,
      headers: { 'Content-Type': 'text/event-stream' },
    },
  );
}
