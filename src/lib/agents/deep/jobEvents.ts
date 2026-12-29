import { EventEmitter } from 'events';
import {
  isRedisEnabled,
  publishChannel,
  subscribeChannel,
} from '@/lib/cache';

export type JobEventType =
  | 'snapshot'
  | 'status'
  | 'plan'
  | 'subagent'
  | 'ui_block'
  | 'sources'
  | 'text_delta'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface JobEventData {
  status?: string;
  block?: {
    id: string;
    data?: Record<string, unknown> & { kind?: string };
  };
  [key: string]: unknown;
}

export interface JobEventEnvelope {
  jobId: string;
  seq: number;
  type: JobEventType;
  timestamp: string;
  data: JobEventData;
}

export type JobControlCommand =
  | { action: 'approve_plan'; editedPlan?: unknown }
  | { action: 'cancel'; reason?: string }
  | { action: 'cancel_subagent'; subagentId: string; reason?: string }
  | { action: 'retry_subagent'; subagentId: string }
  | { action: 'steer'; instruction: string };

const g = globalThis as typeof globalThis & {
  __afRschJobEmitter?: EventEmitter;
  __afRschJobSeq?: Map<string, number>;
};

function getEmitter(): EventEmitter {
  if (!g.__afRschJobEmitter) {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(200);
    g.__afRschJobEmitter = emitter;
  }
  return g.__afRschJobEmitter;
}

function nextSeq(jobId: string): number {
  if (!g.__afRschJobSeq) {
    g.__afRschJobSeq = new Map();
  }
  const cur = (g.__afRschJobSeq.get(jobId) || 0) + 1;
  g.__afRschJobSeq.set(jobId, cur);
  return cur;
}

/**
 * Publishes a durable research job event to both local listeners and Redis Pub/Sub
 * (`af_rsch:job:<jobId>`) so SSE / A2A clients survive refreshes and multi-worker deployments.
 */
export function publishJobEvent(
  jobId: string,
  type: JobEventType,
  data: Record<string, unknown>,
): JobEventEnvelope {
  const envelope: JobEventEnvelope = {
    jobId,
    seq: nextSeq(jobId),
    type,
    timestamp: new Date().toISOString(),
    data,
  };

  getEmitter().emit(`job:${jobId}`, envelope);

  if (isRedisEnabled()) {
    publishChannel(`job:${jobId}`, envelope).catch(() => undefined);
  }

  return envelope;
}

/**
 * Subscribes to live events for `jobId` from local EventEmitter and Redis Pub/Sub,
 * deduplicating envelopes by monotonic sequence number.
 */
export function subscribeJobEvents(
  jobId: string,
  onEvent: (envelope: JobEventEnvelope) => void,
): () => void {
  let lastSeq = 0;
  const deliver = (env: JobEventEnvelope) => {
    if (!env || typeof env !== 'object') return;
    if (typeof env.seq === 'number') {
      if (env.seq <= lastSeq) return;
      lastSeq = env.seq;
    }
    onEvent(env);
  };

  const emitter = getEmitter();
  const channel = `job:${jobId}`;
  emitter.on(channel, deliver);

  const unsubRedis = isRedisEnabled()
    ? subscribeChannel(channel, (payload) => deliver(payload as JobEventEnvelope))
    : () => undefined;

  return () => {
    emitter.off(channel, deliver);
    unsubRedis();
  };
}

/**
 * Publishes a control command (approve_plan, cancel, cancel_subagent, retry_subagent, steer)
 * onto Redis Pub/Sub (`af_rsch:job:<jobId>:control`) for cross-replica/worker delivery.
 */
export async function publishJobControl(
  jobId: string,
  command: JobControlCommand,
): Promise<boolean> {
  if (!isRedisEnabled()) {
    return false;
  }
  return publishChannel(`job:${jobId}:control`, command).catch(() => false);
}

export function subscribeJobControl(
  jobId: string,
  onCommand: (command: JobControlCommand) => void,
): () => void {
  if (!isRedisEnabled()) return () => undefined;
  return subscribeChannel(`job:${jobId}:control`, (payload) => {
    if (
      payload &&
      typeof payload === 'object' &&
      typeof (payload as { action?: unknown }).action === 'string'
    ) {
      onCommand(payload as JobControlCommand);
    }
  });
}
