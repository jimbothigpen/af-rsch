/**
 * A research job's `brief.json`, in core's run-folder file format
 * (`BriefFileSchema`): the agent brief, plus the run record as `run`.
 * It is stored as a job artifact in the database, never on local disk.
 */
import { BriefFileSchema, RUN_FILES } from '@agent-fabric/core/agent';
import { isSensitiveKey, redactSensitiveText } from '@agent-fabric/core/ops';
import type {
  ResearchJobRecord,
  ResearchJobSubagentRecord,
} from '@/lib/db/repository';

export const BRIEF_FILE = RUN_FILES[0];
/** Artifact kind reserved for run files; agent notes never use it. */
export const RUN_FILE_KIND = 'run_file';

/** The job settings the record keeps. Anything else in the config is left out. */
const CONFIG_KEYS = [
  'sources',
  'domains',
  'reviewPlanFirst',
  'disableTimeouts',
  'maxDurationSeconds',
  'maxConcurrency',
  'maxSubagents',
  'saveToCollection',
] as const;

/** Removes the password and secret query parameters of one address. */
function cleanUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  const secret = [...url.searchParams.keys()].filter(
    (name) => name.toLowerCase() === 'sig' || isSensitiveKey(name),
  );
  if (!url.username && !url.password && secret.length === 0) return raw;
  url.username = '';
  url.password = '';
  for (const name of secret) url.searchParams.delete(name);
  return url.toString();
}

function scrub(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value.replace(/https?:\/\/[^\s"'<>]+/gi, cleanUrl));
  }
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, scrub(item)]),
    );
  }
  return value;
}

export function briefText(query: string, instructions?: string): string {
  const extra = instructions?.trim();
  return extra && extra !== 'None'
    ? `${query}\n\nSystem instructions:\n${extra}`
    : query;
}

/** The file's text. `brief` is fixed when the job starts; `run` follows the job. */
export function buildBriefFile(
  brief: string,
  job: ResearchJobRecord,
  subagents: ResearchJobSubagentRecord[],
): string {
  const file = BriefFileSchema.parse(
    scrub({
      brief: brief || '(empty query)',
      run: {
        jobId: job.id,
        status: job.status,
        effort: job.effort,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        completedAt: job.completedAt ?? null,
        config: Object.fromEntries(
          CONFIG_KEYS.filter((key) => job.configJson[key] !== undefined).map(
            (key) => [key, job.configJson[key]],
          ),
        ),
        plan: job.planJson ?? null,
        subagents: subagents.map((s) => ({
          specialist: s.specialist,
          goal: s.goal,
          modelRole: s.modelRole,
          status: s.status,
          stepsUsed: s.stepsUsed,
          maxSteps: s.maxSteps,
          startedAt: s.startedAt ?? null,
          finishedAt: s.finishedAt ?? null,
        })),
        sources: job.sourceRegistryJson.map((s) => ({
          citationId: s.citationId,
          title: s.title,
          url: s.url,
        })),
      },
    }),
  );
  return JSON.stringify(file, null, 2);
}
