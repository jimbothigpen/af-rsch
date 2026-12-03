import { NextResponse } from 'next/server';
import {
  hasScopes,
  requireApiKeyOrSession,
} from '@/lib/auth/apiKeys';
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

export const dynamic = 'force-dynamic';

function rpcResult(id: string | number | null, result: unknown) {
  return NextResponse.json({ jsonrpc: '2.0', id, result });
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
) {
  return NextResponse.json(
    { jsonrpc: '2.0', id, error: { code, message } },
    { status },
  );
}

export async function POST(req: Request) {
  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.response;

  if (
    auth.apiKey &&
    !hasScopes(auth.apiKey.scopes, ['a2a']).ok &&
    !hasScopes(auth.apiKey.scopes, ['search']).ok
  ) {
    return NextResponse.json(
      { error: 'forbidden: requires "a2a" or "search" scope' },
      { status: 403 },
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return rpcError(null, -32700, 'Parse error: invalid JSON', 400);
  }

  const id: string | number | null = body?.id ?? null;
  const method: string = typeof body?.method === 'string' ? body.method : '';
  const params: Record<string, any> =
    body?.params && typeof body.params === 'object' ? body.params : {};

  if (body?.jsonrpc !== '2.0' || !method) {
    return rpcError(id, -32600, 'Invalid JSON-RPC 2.0 request', 400);
  }

  if (method === 'message/send') {
    const parsed = parseA2AMessageParams(params);
    if (!parsed.query) {
      return rpcError(id, -32602, 'Invalid params: message text is required');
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

    return rpcResult(id, snapshotToA2ATask(snapshot));
  }

  if (method === 'message/stream' || method === 'tasks/resubscribe') {
    let taskId = '';
    if (method === 'message/stream') {
      const parsed = parseA2AMessageParams(params);
      if (!parsed.query) {
        return rpcError(id, -32602, 'Invalid params: message text is required');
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
      if (!existing) {
        return rpcError(id, -32001, 'Task not found');
      }
    }

    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const encoder = new TextEncoder();

    const writeEvent = (resultPayload: Record<string, any>) => {
      const frame = JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: resultPayload,
      });
      writer.write(encoder.encode(`data: ${frame}\n\n`)).catch(() => undefined);
    };

    const initialSnap = await getResearchJobSnapshot(taskId);
    if (initialSnap) {
      writeEvent(snapshotToA2ATask(initialSnap));
    }

    if (
      !initialSnap ||
      ['completed', 'failed', 'cancelled'].includes(initialSnap.status)
    ) {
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

      const unsub = subscribeJobEvents(taskId, async (env) => {
        if (closed) return;
        const ts = env.timestamp || new Date().toISOString();

        if (env.type === 'status' || env.type === 'plan' || env.type === 'subagent') {
          const rawStatus =
            env.data?.status || (env.type === 'plan' && env.data?.awaitingApproval ? 'awaiting_approval' : 'running');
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
          writeEvent({
            kind: 'artifact-update',
            taskId,
            contextId: taskId,
            artifact: {
              artifactId: env.data.block.id,
              name: `${env.data.block.data?.kind || 'ui'}.json`,
              parts: [
                {
                  kind: 'data',
                  data: env.data.block.data,
                  mimeType: 'application/json',
                },
              ],
            },
          });
          return;
        }

        if (
          env.type === 'completed' ||
          env.type === 'failed' ||
          env.type === 'cancelled'
        ) {
          const finalSnap = await getResearchJobSnapshot(taskId);
          if (finalSnap) {
            const task = snapshotToA2ATask(finalSnap);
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

  if (method === 'tasks/get') {
    const taskId = String(params.id || params.taskId || '').trim();
    if (!taskId) {
      return rpcError(id, -32602, 'Invalid params: task id required');
    }
    const snap = await getResearchJobSnapshot(taskId);
    if (!snap) {
      return rpcError(id, -32001, 'Task not found');
    }
    return rpcResult(id, snapshotToA2ATask(snap));
  }

  if (method === 'tasks/cancel') {
    const taskId = String(params.id || params.taskId || '').trim();
    if (!taskId) {
      return rpcError(id, -32602, 'Invalid params: task id required');
    }
    const snap = await getResearchJobSnapshot(taskId);
    if (!snap) {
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
