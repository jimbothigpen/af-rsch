import type { ResearchPlan } from './types';
import {
  publishJobControl,
  subscribeJobControl,
  type JobControlCommand,
} from './jobEvents';

export interface ActiveJobController {
  jobId: string;
  userId?: string | null;
  createdBy?: string | null;
  tenantId?: string | null;
  cancelJob: (reason?: string) => void;
  cancelSubagent: (subagentId: string, reason?: string) => boolean;
  retrySubagent: (subagentId: string) => {
    ok: boolean;
    subagentId?: string;
    error?: string;
  };
  approvePlan: (editedPlan?: ResearchPlan) => boolean;
  steer: (instruction: string) => void;
}

const g = globalThis as typeof globalThis & {
  __afRschActiveJobs?: Map<string, ActiveJobController>;
  __afRschActiveJobUnsubs?: Map<string, () => void>;
};

function getRegistry(): Map<string, ActiveJobController> {
  if (!g.__afRschActiveJobs) {
    g.__afRschActiveJobs = new Map();
  }
  return g.__afRschActiveJobs;
}

function getUnsubs(): Map<string, () => void> {
  if (!g.__afRschActiveJobUnsubs) {
    g.__afRschActiveJobUnsubs = new Map();
  }
  return g.__afRschActiveJobUnsubs;
}

export function registerActiveJob(controller: ActiveJobController): void {
  getRegistry().set(controller.jobId, controller);
  // Also listen for cross-replica control commands over Redis Pub/Sub
  const unsub = subscribeJobControl(controller.jobId, (cmd) => {
    applyControlLocally(controller, cmd);
  });
  getUnsubs().set(controller.jobId, unsub);
}

export function unregisterActiveJob(jobId: string): void {
  getRegistry().delete(jobId);
  const unsub = getUnsubs().get(jobId);
  if (unsub) {
    unsub();
    getUnsubs().delete(jobId);
  }
}

export function getActiveJob(jobId: string): ActiveJobController | undefined {
  return getRegistry().get(jobId);
}

function applyControlLocally(
  controller: ActiveJobController,
  cmd: JobControlCommand,
): { ok: boolean; subagentId?: string; error?: string } {
  switch (cmd.action) {
    case 'approve_plan':
      return {
        ok: controller.approvePlan(
          cmd.editedPlan as Parameters<ActiveJobController['approvePlan']>[0],
        ),
      };
    case 'cancel':
      controller.cancelJob(cmd.reason);
      return { ok: true };
    case 'cancel_subagent':
      return { ok: controller.cancelSubagent(cmd.subagentId, cmd.reason) };
    case 'retry_subagent':
      return controller.retrySubagent(cmd.subagentId);
    case 'steer':
      controller.steer(cmd.instruction);
      return { ok: true };
  }
}

export interface JobControlDispatchResult {
  deliveredLocally: boolean;
  ok: boolean;
  published?: boolean;
  delivery: 'delivered' | 'accepted locally' | 'failed';
  subagentId?: string;
  error?: string;
}

/**
 * Dispatches a control command locally if the job is hosted in this replica,
 * or broadcasts over Redis Pub/Sub for multi-replica / worker execution.
 */
export async function dispatchJobControl(
  jobId: string,
  command: JobControlCommand,
): Promise<JobControlDispatchResult> {
  const local = getActiveJob(jobId);
  if (local) {
    const res = applyControlLocally(local, command);
    return {
      deliveredLocally: true,
      delivery: res.ok ? 'delivered' : 'failed',
      ...res,
    };
  }
  const published = await publishJobControl(jobId, command);
  return {
    deliveredLocally: false,
    ok: true,
    published,
    delivery: published ? 'delivered' : 'accepted locally',
  };
}
