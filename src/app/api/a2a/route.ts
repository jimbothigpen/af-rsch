import { randomBytes } from 'node:crypto';
import {
  A2aError,
  A2A_JSONRPC_ERROR_CODES,
  createA2aHandler,
  type A2aSkillInput,
} from '@agent-fabric/core/a2a';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import {
  hasScopes,
  requireApiKeyOrSession,
} from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import { createSseStreamResponse } from '@/lib/utils/stream';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { getActorOwnerSubject } from '@/lib/rag/service';
import type { RagActor } from '@/lib/rag/types';
import {
  getResearchJobSnapshot,
  startAsyncResearchJob,
  waitForResearchJobTerminal,
} from '@/lib/agents/deep';
import {
  A2A_SKILLS,
  DEFAULT_A2A_SKILL_ID,
  parseA2AMessageParams,
  snapshotToA2ATask,
  streamResearchJob,
} from '@/lib/a2a';
import { isA2UIRequested } from '@/lib/a2ui';

export const dynamic = 'force-dynamic';

function canAccessResearchJob(
  snap: { userId?: string | null; createdBy?: string | null; tenantId: string },
  actor: RagActor,
): boolean {
  if (normalizeTenantId(snap.tenantId) !== normalizeTenantId(actor.tenantId)) {
    return false;
  }
  if (actor.role === 'admin') return true;
  const callerSubject = getActorOwnerSubject(actor);
  const ownerSubject = snap.createdBy ?? snap.userId ?? null;
  return Boolean(callerSubject && ownerSubject === callerSubject);
}

type RpcBody = {
  method?: unknown;
  params?: {
    message?: { taskId?: unknown };
    metadata?: { a2ui?: unknown };
  };
} | null;

/**
 * A2A v1.0.0 handler for one authenticated request. `assignedJobId` is the id
 * the route put on a streaming message so core's events carry the job id.
 */
function createResearchA2aHandler(
  actor: RagActor,
  includeA2UI: boolean,
  assignedJobId: string | undefined,
) {
  const start = async (input: A2aSkillInput) => {
    if (input.message.taskId !== assignedJobId) {
      throw new A2aError(
        A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
        'Continuing a task is not supported; use the REST job control',
      );
    }
    const parsed = parseA2AMessageParams({ ...input });
    if (!parsed.query) {
      throw new A2aError(
        A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
        'Invalid params: message text is required',
      );
    }
    const started = await startAsyncResearchJob({
      jobId: assignedJobId,
      query: parsed.query,
      mode: parsed.effort,
      sources: parsed.sources,
      reviewPlanFirst: parsed.reviewPlanFirst,
      disableTimeouts: parsed.disableTimeouts,
      maxDurationSeconds: parsed.maxDurationSeconds,
      saveToCollection: parsed.saveToCollection,
      ragActor: actor,
      userId: getActorOwnerSubject(actor),
    });
    return { jobId: started.jobId, parsed };
  };

  return createA2aHandler({
    authorize: () => ({
      subject: getActorOwnerSubject(actor) ?? undefined,
      tenantId: actor.tenantId,
    }),
    defaultSkillId: DEFAULT_A2A_SKILL_ID,
    skills: A2A_SKILLS.map((skill) => ({
      ...skill,
      handler: async (input) => {
        const { jobId, parsed } = await start(input);
        const snapshot = parsed.blocking
          ? await waitForResearchJobTerminal(
              jobId,
              parsed.disableTimeouts
                ? 0
                : (parsed.maxDurationSeconds ?? 300) * 1000,
            )
          : await getResearchJobSnapshot(jobId);
        if (!snapshot) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR,
            'Failed to load created task',
          );
        }
        return { task: snapshotToA2ATask(snapshot, { includeA2UI }) };
      },
      stream: async function* (input, context) {
        let jobId: string;
        try {
          ({ jobId } = await start(input));
        } catch (err) {
          if (err instanceof A2aError) throw err;
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR,
            'Internal error',
          );
        }
        yield* streamResearchJob(jobId, context.signal, includeA2UI);
      },
    })),
    // Plan approval and cancel are REST job control, so no `cancelTask`.
    tasks: {
      getTask: async (params) => {
        const taskId = String(params?.id || '').trim();
        if (!taskId) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: task id required',
          );
        }
        const snap = await getResearchJobSnapshot(taskId);
        if (!snap || !canAccessResearchJob(snap, actor)) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND,
            'Task not found',
          );
        }
        return snapshotToA2ATask(snap, { includeA2UI });
      },
      subscribeToTask: async (params, context) => {
        const taskId = String(params?.id || '').trim();
        if (!taskId) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: task id required',
          );
        }
        const snap = await getResearchJobSnapshot(taskId);
        if (!snap || !canAccessResearchJob(snap, actor)) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND,
            'Task not found',
          );
        }
        return streamResearchJob(taskId, context.signal, includeA2UI);
      },
    },
  });
}

/**
 * Re-frames core's event stream through the shared SSE helper, which adds
 * heartbeats and tells the job stream when the caller cancels or disconnects.
 */
function withSseLifecycle(
  events: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  abort: () => void,
): Response {
  return createSseStreamResponse(
    (stream) => {
      const reader = events
        .pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>)
        .getReader();
      void (async () => {
        let buffer = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const frames = (buffer + value).split('\n\n');
            buffer = frames.pop() ?? '';
            for (const frame of frames) {
              stream.send({ data: frame.replace(/^data: /, '') });
            }
          }
        } finally {
          stream.close();
        }
      })();
      return abort;
    },
    { signal },
  );
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.response;

  if (
    auth.apiKey &&
    !hasScopes(auth.apiKey.scopes, ['rsch:research:run']).ok
  ) {
    return apiError(403, 'forbidden', 'Requires "rsch:research:run" scope');
  }

  const parsedBody = await parseJsonBody<RpcBody>(req);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data;
  const method = body?.method;
  const params = body?.params;

  let assignedJobId: string | undefined;
  if (method === 'SendMessage' || method === 'SendStreamingMessage') {
    if (
      parseA2AMessageParams({ ...params }).saveToCollection &&
      auth.apiKey &&
      !hasScopes(auth.apiKey.scopes, ['rsch:rag:write']).ok
    ) {
      return apiError(
        403,
        'forbidden',
        'Requires "rsch:rag:write" scope for saveToCollection',
      );
    }
    const message = params?.message;
    if (
      method === 'SendStreamingMessage' &&
      message &&
      message.taskId === undefined
    ) {
      assignedJobId = `job_${randomBytes(6).toString('hex')}`;
      message.taskId = assignedJobId;
    }
  }

  const abort = new AbortController();
  if (req.signal.aborted) abort.abort();
  req.signal.addEventListener('abort', () => abort.abort(), { once: true });

  const headers = new Headers(req.headers);
  headers.delete('content-length');
  const handler = createResearchA2aHandler(
    auth.actor,
    isA2UIRequested(req, params?.metadata?.a2ui),
    assignedJobId,
  );
  const res = await handler(
    new Request(req.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abort.signal,
    }),
  );

  if (res.body && res.headers.get('content-type')?.startsWith('text/event-stream')) {
    return withSseLifecycle(res.body, req.signal, () => abort.abort());
  }
  return res;
}
