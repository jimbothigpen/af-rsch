import { desc, eq } from 'drizzle-orm';
import { createAuditWriter, type AuditStore } from '@agent-fabric/core/auth';
import type { AuditLogRow } from '@agent-fabric/core/auth';
import {
createLogger,
redactSensitiveFields,
redactSensitiveText,
} from '@agent-fabric/core/ops';
import { connectDb, getDbBackend, getPgDb, getPgReadDb, getSqliteDb } from '../db/client';
import { auditLogs } from '../db/schema.sqlite';
import { auditLogsPg } from '../db/schema.pg';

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
action: string;
summary: string;
outcome: AuditOutcome;
/** Tenant scope; defaults to `'default'`. */
tenantId?: string;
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

const logger = createLogger('af-rsch');
export { logger as auditLogger };

function normalizeActor(actor: AuditActor): string {
if (!actor) return 'anonymous';
if (typeof actor === 'string') return actor;
return actor.id || actor.username || 'anonymous';
}

function normalizeTenant(tenantId?: string | null): string {
const trimmed = typeof tenantId === 'string' ? tenantId.trim() : '';
return trimmed !== '' ? trimmed : 'default';
}

/**
* Persists audit rows into the `audit_logs` table on either backend.
*
* Failures (e.g. the table has not been migrated yet in unit tests) are
* swallowed so auditing never breaks a request.
*/
const dbAuditStore: AuditStore = {
async insert(row: AuditLogRow) {
await connectDb();
const record = {
id: crypto.randomUUID(),
actor: row.actor,
authMethod: row.authMethod,
resourceType: row.resourceType,
resourceId: row.resourceId,
action: row.action,
summary: row.summary,
detail: row.detail,
tenantId: normalizeTenant(row.tenantId),
createdAt: row.createdAt.toISOString(),
};

if (getDbBackend() === 'postgres') {
await getPgDb().insert(auditLogsPg).values(record);
} else {
await getSqliteDb().insert(auditLogs).values(record);
}
},
};

const persistAuditRow = createAuditWriter({ store: dbAuditStore });

/**
* Emits a single structured JSON audit line via console.info and persists a
* redacted row into `audit_logs` (failing open to the logger).
* Callers must pass only non-sensitive summaries; never include tokens,
* API keys, passwords, cookies, or raw request bodies.
*/
export function logAuditEvent(event: AuditEvent): void {
const tenantId = normalizeTenant(event.tenantId);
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
console.info(JSON.stringify(record));

persistAuditRow({
actor: record.actor,
authMethod: record.authMethod,
resourceType: event.resource,
action: event.action,
summary: record.summary,
detail: { outcome: event.outcome, resource: event.resource },
tenantId,
}).catch((err) => {
logger.debug('audit row not persisted (database unavailable)', {
error: err instanceof Error ? err.message : String(err),
});
});
}

/** Persists a redacted audit row directly (used by MCP tool handlers). */
export async function writeAuditLog(input: {
actor?: string | null;
authMethod?: string | null;
resourceType?: string | null;
resourceId?: string | null;
action: string;
summary?: string | null;
detail?: unknown;
tenantId?: string | null;
}): Promise<AuditLogRow | null> {
try {
return await persistAuditRow(input);
} catch (err) {
logger.warn('audit row not persisted (database unavailable)', {
error: err instanceof Error ? err.message : String(err),
});
return null;
}
}

/** Returns the most recent audit rows, newest first. */
export async function listAuditLogs(
  limit = 100,
  tenantId?: string,
): Promise<AuditLogRecord[]> {
await connectDb();
const take = Math.max(1, Math.min(500, Math.round(limit)));
const scopedTenant = tenantId ? normalizeTenant(tenantId) : null;

if (getDbBackend() === 'postgres') {
const base = getPgReadDb().select().from(auditLogsPg);
const rows = await (scopedTenant
? base.where(eq(auditLogsPg.tenantId, scopedTenant))
: base
)
.orderBy(desc(auditLogsPg.createdAt))
.limit(take);
return rows.map((r) => ({
id: r.id,
actor: r.actor ?? null,
authMethod: r.authMethod ?? null,
resourceType: r.resourceType ?? null,
resourceId: r.resourceId ?? null,
action: r.action,
summary: r.summary ?? null,
detail: r.detail ?? null,
tenantId: normalizeTenant(r.tenantId),
createdAt: r.createdAt,
}));
}

const base = getSqliteDb().select().from(auditLogs);
const rows = await (scopedTenant
? base.where(eq(auditLogs.tenantId, scopedTenant))
: base
)
.orderBy(desc(auditLogs.createdAt))
.limit(take);
return rows.map((r) => ({
id: r.id,
actor: r.actor ?? null,
authMethod: r.authMethod ?? null,
resourceType: r.resourceType ?? null,
resourceId: r.resourceId ?? null,
action: r.action,
summary: r.summary ?? null,
detail: r.detail ?? null,
tenantId: normalizeTenant(r.tenantId),
createdAt: r.createdAt,
}));
}
