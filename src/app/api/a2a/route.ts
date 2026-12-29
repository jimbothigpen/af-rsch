import { NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { createSseStreamResponse } from '@/lib/utils/stream';
import { apiError } from '@agent-fabric/core/ops';
import {
  hasScopes,
  requireApiKeyOrSession,
} from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { getActorOwnerSubject } from '@/lib/rag/service';
import type { RagActor } from '@/lib/rag/types';
import {
  dispatchJobControl,
  getResearchJobSnapshot,
  startAsyncResearchJob,
  subscribeJobEvents,
  waitForResearchJobTerminal,
} from '@/lib/agents/deep';
import {
  mapJobStatusToA2AState,
  parseA2AMessageParams,
  snapshotToA2ATask,
} from '@/lib/a2a';
import {
  isA2UIRequested,
  parseA2UIUserAction,
  richUIBlockToA2UISurface,
  toA2ADataPart,
} from '@/lib/a2ui';
import type { RichUIBlockData } from '@/lib/types';

export const dynamic = 'force-dynamic';

function rpcResult(id: string | number | null, result: unknown) {
  return NextResponse.json({ jsonrpc: '2.0', id, result });
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
) {
  return NextResponse.json(
    { jsonrpc: '2.0', id, error: { code, message } },
    { status: 200 },
  );
}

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

  const parsedBody = await parseJsonBody<{
    jsonrpc?: unknown;
    id?: string | number | null;
    method?: unknown;
    params?: unknown;
  }>(req);
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data;

  const id: string | number | null = body?.id ?? null;
  const method: string = typeof body?.method === 'string' ? body.method : '';
  const params: {
    id?: unknown;
    taskId?: unknown;
    contextId?: unknown;
    metadata?: { a2ui?: unknown };
    message?: { parts?: unknown };
  } =
    body?.params && typeof body.params === 'object' ? body.params : {};

  if (body?.jsonrpc !== '2.0' || !method) {
    return apiError(400, 'invalid_request', 'Invalid JSON-RPC 2.0 request');
  }

  const includeA2UI = isA2UIRequested(req, params?.metadata?.a2ui);

  if (method === 'message/send') {
    // Handle incoming A2UI userAction parts (e.g., Approve / Cancel Plan buttons)
    const msgParts: { kind?: unknown; data?: unknown }[] = Array.isArray(params?.message?.parts)
      ? params.message.parts
      : [];
    for (const part of msgParts) {
      if (part?.kind === 'data' && part.data) {
        const ua = parseA2UIUserAction(part.data);
        if (ua && (ua.name === 'approve_plan' || ua.name === 'cancel_plan')) {
          const targetJobId = String(
            ua.context?.jobId || params?.taskId || params?.contextId || '',
          ).trim();
          if (!targetJobId) {
            return rpcError(id, -32602, 'Invalid A2UI userAction: jobId is required');
          }
          const existingSnap = await getResearchJobSnapshot(targetJobId);
          if (!existingSnap || !canAccessResearchJob(existingSnap, auth.actor)) {
            return rpcError(id, -32001, 'Task not found');
          }
          if (ua.name === 'approve_plan' && ua.context?.approved !== false) {
            await dispatchJobControl(targetJobId, {
              action: 'approve_plan',
              editedPlan: ua.context?.editedPlan,
            });
          } else {
            await dispatchJobControl(targetJobId, {
              action: 'cancel',
              reason: 'Cancelled via A2UI userAction',
            });
          }
          const updatedSnap = await getResearchJobSnapshot(targetJobId);
          if (!updatedSnap) {
            return rpcError(id, -32001, 'Task not found');
          }
          return rpcResult(id, snapshotToA2ATask(updatedSnap, { includeA2UI }));
        }
      }
    }

    const parsed = parseA2AMessageParams(params);
    if (!parsed.query) {
      return rpcError(id, -32602, 'Invalid params: message text is required');
    }
    if (
      parsed.saveToCollection &&
      auth.apiKey &&
      !hasScopes(auth.apiKey.scopes, ['rsch:rag:write']).ok
    ) {
      return apiError(
        403,
        'forbidden',
        'Requires "rsch:rag:write" scope for saveToCollection',
      );
    }

    const started = await startAsyncResearchJob({
      query: parsed.query,
      mode: parsed.effort,
      sources: parsed.sources,
      reviewPlanFirst: parsed.reviewPlanFirst,
      disableTimeouts: parsed.disableTimeouts,
      maxDurationSeconds: parsed.maxDurationSeconds,
      saveToCollection: parsed.saveToCollection,
      ragActor: auth.actor,
      userId: getActorOwnerSubject(auth.actor),
    });

    const snapshot = parsed.blocking
      ? await waitForResearchJobTerminal(
          started.jobId,
          parsed.disableTimeouts
            ? 0
            : (parsed.maxDurationSeconds ?? 300) * 1000,
        )
      : await getResearchJobSnapshot(started.jobId);

    if (!snapshot) {
      return rpcError(id, -32603, 'Failed to load created task');
    }

    return rpcResult(id, snapshotToA2ATask(snapshot, { includeA2UI }));
  }

  if (method === 'message/stream' || method === 'tasks/resubscribe') {
    let taskId = '';
    if (method === 'message/stream') {
      const parsed = parseA2AMessageParams(params);
      if (!parsed.query) {
        return rpcError(id, -32602, 'Invalid params: message text is required');
      }
      if (
        parsed.saveToCollection &&
        auth.apiKey &&
        !hasScopes(auth.apiKey.scopes, ['rsch:rag:write']).ok
      ) {
        return apiError(
          403,
          'forbidden',
          'Requires "rsch:rag:write" scope for saveToCollection',
        );
      }
      const started = await startAsyncResearchJob({
        query: parsed.query,
        mode: parsed.effort,
        sources: parsed.sources,
        reviewPlanFirst: parsed.reviewPlanFirst,
        disableTimeouts: parsed.disableTimeouts,
        maxDurationSeconds: parsed.maxDurationSeconds,
        saveToCollection: parsed.saveToCollection,
        ragActor: auth.actor,
        userId: auth.actor.userId ?? null,
      });
      taskId = started.jobId;
    } else {
      taskId = String(params.id || params.taskId || '').trim();
      if (!taskId) {
        return rpcError(id, -32602, 'Invalid params: task id required');
      }
      const existing = await getResearchJobSnapshot(taskId);
      if (!existing || !canAccessResearchJob(existing, auth.actor)) {
        return rpcError(id, -32001, 'Task not found');
      }
    }

    const initialSnap = await getResearchJobSnapshot(taskId);
    return createSseStreamResponse(
      (stream) => {
        const writeEvent = (resultPayload: object) => {
          stream.send({
            data: JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: resultPayload,
            }),
          });
        };

        if (initialSnap) {
          writeEvent(snapshotToA2ATask(initialSnap, { includeA2UI }));
        }

        if (
          !initialSnap ||
          ['completed', 'failed', 'cancelled'].includes(initialSnap.status)
        ) {
          stream.close();
          return;
        }

        return subscribeJobEvents(taskId, async (env) => {
          if (stream.closed) return;
          const ts = env.timestamp || new Date().toISOString();

          if (
            env.type === 'status' ||
            env.type === 'plan' ||
            env.type === 'subagent'
          ) {
            const rawStatus =
              env.data?.status ||
              (env.type === 'plan' && env.data?.awaitingApproval
                ? 'awaiting_approval'
                : 'running');
            writeEvent({
              kind: 'status-update',
              taskId,
              contextId: taskId,
              final: false,
              status: {
                state: mapJobStatusToA2AState(rawStatus),
                timestamp: ts,
                message: {
                  kind: 'message',
                  role: 'agent',
                  parts: [
                    {
                      kind: 'data',
                      data: { event: env.type, ...env.data },
                      mimeType: 'application/json',
                    },
                  ],
                },
              },
            });
            return;
          }

          if (env.type === 'ui_block' && env.data?.block) {
            const uiParts: object[] = [
              {
                kind: 'data',
                data: env.data.block.data,
                mimeType: 'application/json',
              },
            ];
            if (includeA2UI && env.data.block.data) {
              const surface = richUIBlockToA2UISurface(
                env.data.block.id,
                env.data.block.data as RichUIBlockData,
              );
              uiParts.push(toA2ADataPart(surface.surfaceId, surface.messages));
            }
            writeEvent({
              kind: 'artifact-update',
              taskId,
              contextId: taskId,
              artifact: {
                artifactId: env.data.block.id,
                name: `${env.data.block.data?.kind || 'ui'}.json`,
                parts: uiParts,
              },
            });
            return;
          }

          if (
            env.type === 'completed' ||
            env.type === 'failed' ||
            env.type === 'cancelled'
          ) {
            let finalSnap: Awaited<
              ReturnType<typeof getResearchJobSnapshot>
            > | null = null;
            try {
              finalSnap = await getResearchJobSnapshot(taskId);
            } catch {
              finalSnap = null;
            }
            if (finalSnap) {
              const task = snapshotToA2ATask(finalSnap, { includeA2UI });
              for (const artifact of task.artifacts || []) {
                writeEvent({
                  kind: 'artifact-update',
                  taskId,
                  contextId: taskId,
                  lastChunk: true,
                  artifact,
                });
              }
              writeEvent({
                kind: 'status-update',
                taskId,
                contextId: taskId,
                final: true,
                status: task.status,
              });
            } else {
              writeEvent({
                kind: 'status-update',
                taskId,
                contextId: taskId,
                final: true,
                status: {
                  state: mapJobStatusToA2AState(env.type),
                  timestamp: ts,
                },
              });
            }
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

  if (method === 'tasks/get') {
    const taskId = String(params.id || params.taskId || '').trim();
    if (!taskId) {
      return rpcError(id, -32602, 'Invalid params: task id required');
    }
    const snap = await getResearchJobSnapshot(taskId);
    if (!snap || !canAccessResearchJob(snap, auth.actor)) {
      return rpcError(id, -32001, 'Task not found');
    }
    return rpcResult(id, snapshotToA2ATask(snap, { includeA2UI }));
  }

  if (method === 'tasks/cancel') {
    const taskId = String(params.id || params.taskId || '').trim();
    if (!taskId) {
      return rpcError(id, -32602, 'Invalid params: task id required');
    }
    const snap = await getResearchJobSnapshot(taskId);
    if (!snap || !canAccessResearchJob(snap, auth.actor)) {
      return rpcError(id, -32001, 'Task not found');
    }
    await dispatchJobControl(taskId, {
      action: 'cancel',
      reason: 'Cancelled via A2A tasks/cancel',
    });
    const updated = (await getResearchJobSnapshot(taskId)) || {
      ...snap,
      status: 'cancelled',
    };
    return rpcResult(id, snapshotToA2ATask({ ...updated, status: 'cancelled' }));
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}
