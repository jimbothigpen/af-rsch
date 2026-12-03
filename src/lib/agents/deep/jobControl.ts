import type { ResearchPlan } from './types';

export interface ActiveJobController {
  jobId: string;
  userId?: string | null;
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
};

function getRegistry(): Map<string, ActiveJobController> {
  if (!g.__afRschActiveJobs) {
    g.__afRschActiveJobs = new Map();
  }
  return g.__afRschActiveJobs;
}

export function registerActiveJob(controller: ActiveJobController): void {
  getRegistry().set(controller.jobId, controller);
}

export function unregisterActiveJob(jobId: string): void {
  getRegistry().delete(jobId);
}

export function getActiveJob(jobId: string): ActiveJobController | undefined {
  return getRegistry().get(jobId);
}
