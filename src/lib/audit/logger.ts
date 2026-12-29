import type { AuditEntryInput, AuditLogRow } from '@agent-fabric/core/auth';
import { auditContract, isAuditExcluded } from '@agent-fabric/core/contract';
import {
  listAudit,
  resolveTenantId,
  writeAudit,
  type TransactionClient,
} from '@agent-fabric/core/db';
import {
  redactSensitiveFields,
  redactSensitiveText,
} from '@agent-fabric/core/ops';
import { connectDb, getCoreDbClient, getDbBackend, getPgReadDb } from '../db/client';
import { errorFields, logger } from '../logger';

export type AuditOutcome = 'success' | 'failure' | 'denied';

export type AuditActor =
| string
| {
id?: string | null;
username?: string | null;
role?: string | null;
}
| null
| undefined;

export interface AuditEvent {
actor: AuditActor;
authMethod: string;
resource: string;
/** Audit action in `<thing>.<verb>` lower-case form using `auditContract.verbs`. */
action: string;
summary: string;
outcome: AuditOutcome;
/** Tenant scope; defaults to `'default'`. */
tenantId?: string;
}

const AUDIT_ACTION_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const AUDIT_VERB_SET = new Set<string>(auditContract.verbs);

/** Returns true when `action` satisfies `@agent-fabric/core/contract`'s `auditContract`. */
export function isValidAuditAction(
  action: string,
  resourceType?: string | null,
): boolean {
  if (action !== action.toLowerCase()) return false;
  if (isAuditExcluded(action, resourceType)) return false;
  if (action === auditContract.mcpToolAction) return true;
  if (action.startsWith('mcp.tool.')) return false;
  if (!AUDIT_ACTION_RE.test(action)) return false;
  const verb = action.split('.').at(-1) ?? '';
  return AUDIT_VERB_SET.has(verb);
}

export interface AuditLogRecord {
id: string;
actor: string | null;
authMethod: string | null;
resourceType: string | null;
resourceId: string | null;
action: string;
summary: string | null;
detail: string | null;
tenantId: string;
createdAt: string;
}

export { logger as auditLogger };

function normalizeActor(actor: AuditActor): string {
if (!actor) return 'anonymous';
if (typeof actor === 'string') return actor;
return actor.id || actor.username || 'anonymous';
}

/**
 * Writes one redacted row with core's writer and throws what it swallows. With
 * `tx` the row is part of that transaction.
 */
async function persistAuditRow(
  input: AuditEntryInput,
  tx?: TransactionClient,
): Promise<AuditLogRow | null> {
  if (!tx) await connectDb();
  let failure: { error: unknown } | undefined;
  const row = await writeAudit(tx ?? getCoreDbClient(), input, {
    onAuditError: (error) => {
      failure = { error };
    },
  });
  if (failure) throw failure.error;
  return row;
}

/**
* Emits a single structured JSON audit line via the structured logger and persists a
* redacted row into `audit_logs` (failing open to the logger).
* Callers must pass only non-sensitive summaries; never include tokens,
* API keys, passwords, cookies, or raw request bodies.
*/
export function logAuditEvent(event: AuditEvent): void {
const tenantId = resolveTenantId(event.tenantId);
const record = redactSensitiveFields({
type: 'audit',
timestamp: new Date().toISOString(),
actor: normalizeActor(event.actor),
authMethod: event.authMethod,
resource: event.resource,
action: event.action,
summary: redactSensitiveText(event.summary),
outcome: event.outcome,
tenantId,
});
logger.info('audit', record);

persistAuditRow({
actor: record.actor,
authMethod: record.authMethod,
resourceType: event.resource,
action: event.action,
summary: record.summary,
detail: { outcome: event.outcome, resource: event.resource },
tenantId,
}).catch((err) => {
logger.debug('audit row not persisted (database unavailable)', errorFields(err));
});
}

/**
 * Persists a redacted audit row directly (used by MCP tool handlers). A failed
 * write returns null; inside the transaction `tx` it throws, so the change is
 * rolled back with it.
 */
export async function writeAuditLog(
  input: AuditEntryInput,
  { tx }: { tx?: TransactionClient } = {},
): Promise<AuditLogRow | null> {
  try {
    return await persistAuditRow(input, tx);
  } catch (err) {
    if (tx) throw err;
    logger.warn('audit row not persisted (database unavailable)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** The most recent audit rows of one tenant (`'default'` when none is named), newest first. */
export async function listAuditLogs(
  limit = 100,
  tenantId?: string,
): Promise<AuditLogRecord[]> {
  return (await listAuditLogPage(limit, tenantId)).items;
}

/** One keyset page of the tenant's audit log, newest first. */
export async function listAuditLogPage(
  limit = 100,
  tenantId?: string,
  cursor?: string,
): Promise<{ items: AuditLogRecord[]; nextCursor: string | null }> {
  await connectDb();
  const backend = getDbBackend();
  const { items, nextCursor } = await listAudit(
    // PostgreSQL reads go to the replica when a read URL is set.
    backend === 'postgres' ? getPgReadDb() : getCoreDbClient(),
    {
      tenantId: resolveTenantId(tenantId),
      limit: Math.max(1, Math.round(limit)),
      cursor,
    },
    { backend, maxLimit: 500 },
  );
  const records = items.map((r) => ({
    id: r.id,
    actor: r.actor,
    authMethod: r.authMethod,
    resourceType: r.resourceType,
    resourceId: r.resourceId,
    action: r.action,
    summary: r.summary,
    detail: r.detail,
    tenantId: r.tenantId,
    createdAt: r.createdAt.toISOString(),
  }));
  return { items: records, nextCursor };
}
