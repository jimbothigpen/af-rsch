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
}

function normalizeActor(actor: AuditActor): string {
  if (!actor) return 'anonymous';
  if (typeof actor === 'string') return actor;
  return actor.id || actor.username || 'anonymous';
}

/**
 * Emits a single structured JSON audit line via console.info.
 * Callers must pass only non-sensitive summaries; never include tokens,
 * API keys, passwords, cookies, or raw request bodies.
 */
export function logAuditEvent(event: AuditEvent): void {
  const record = {
    type: 'audit',
    timestamp: new Date().toISOString(),
    actor: normalizeActor(event.actor),
    authMethod: event.authMethod,
    resource: event.resource,
    action: event.action,
    summary: event.summary,
    outcome: event.outcome,
  };
  console.info(JSON.stringify(record));
}
