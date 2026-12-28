import { acquireLockHandle } from '../cache';
import { errorFields, logger } from '../logger';
import { getEnvBool, getEnvInt } from '../config/env';
import { ragRepo } from './repository';
import { recrawlDocument, SYSTEM_ADMIN_ACTOR } from './service';

let schedulerTimer: NodeJS.Timeout | null = null;
let isRunningCycle = false;

export async function runDueRecrawlsOnce(batchSize?: number): Promise<{
  skipped?: string;
  processed: number;
  updated: number;
  unchanged: number;
  errors: number;
}> {
  if (isRunningCycle) {
    return { skipped: 'already-running', processed: 0, updated: 0, unchanged: 0, errors: 0 };
  }

  const limit = Math.max(
    1,
    Math.min(50, batchSize ?? getEnvInt('AF_RSCH_RAG_REFRESH_BATCH_SIZE', 5) ?? 5),
  );
  const lock = await acquireLockHandle('rag:refresh:leader', 240_000);
  if (!lock) {
    return { skipped: 'lock-held', processed: 0, updated: 0, unchanged: 0, errors: 0 };
  }

  isRunningCycle = true;
  let processed = 0;
  let updated = 0;
  let unchanged = 0;
  let errors = 0;

  try {
    const nowIso = new Date().toISOString();
    const dueDocs = await ragRepo.listDueDocumentsForRecrawl(nowIso, limit);

    for (const doc of dueDocs) {
      processed++;
      try {
        const res = await recrawlDocument(doc.id, {
          ...SYSTEM_ADMIN_ACTOR,
          tenantId: doc.tenantId,
        });
        if (res.unchanged) {
          unchanged++;
        } else {
          updated++;
        }
      } catch (err) {
        errors++;
        logger.warn('scheduled RAG recrawl failed', {
          documentId: doc.id,
          ...errorFields(err),
        });
      }
    }
  } finally {
    isRunningCycle = false;
    await lock.release().catch(() => undefined);
  }

  return { processed, updated, unchanged, errors };
}

export function startRagRefreshScheduler(): void {
  if (schedulerTimer) return;
  if (!getEnvBool('AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED', true)) {
    return;
  }

  const pollSeconds = Math.max(
    30,
    Math.min(86400, getEnvInt('AF_RSCH_RAG_REFRESH_POLL_SECONDS', 300) ?? 300),
  );

  schedulerTimer = setInterval(() => {
    runDueRecrawlsOnce().catch((err) => {
      logger.warn('RAG refresh scheduler tick error', errorFields(err));
    });
  }, pollSeconds * 1000);

  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
}

export function stopRagRefreshScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
