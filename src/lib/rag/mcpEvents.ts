/**
 * Opt-in subscription to the events of one MCP server named by the
 * administrator. Each event carries `data.url`, which is ingested again into
 * the configured collection. Off unless `AF_RSCH_MCP_EVENTS_ENABLED` is true.
 */
import crypto from 'node:crypto';
import { createSqlCursorStore, subscribeMcpEvents } from '@agent-fabric/core/mcp';
import { createGuardedFetch } from '@agent-fabric/core/net';
import { isPublicError } from '@agent-fabric/core/ops';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '@agent-fabric/core/auth';
import { acquireLockHandle } from '../cache';
import { getEnvBool, getEnvOrFile } from '../config/env';
import { getCoreDbClient } from '../db/client';
import { errorFields, logger } from '../logger';
import { ingestUrl, SYSTEM_ADMIN_ACTOR } from './service';

export type McpEventsIngest = { stop: () => Promise<void> };

const setting = (name: string) =>
  (getEnvOrFile(`AF_RSCH_MCP_EVENTS_${name}`) || '').trim();

function readSettings() {
  if (!getEnvBool('AF_RSCH_MCP_EVENTS_ENABLED', false)) return null;
  const url = setting('URL');
  const event = setting('EVENT');
  const collectionId = setting('COLLECTION_ID');
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (
    !parsed ||
    !['http:', 'https:'].includes(parsed.protocol) ||
    !event ||
    !collectionId
  ) {
    logger.error(
      'MCP event subscription is off: set AF_RSCH_MCP_EVENTS_URL (http or https), AF_RSCH_MCP_EVENTS_EVENT and AF_RSCH_MCP_EVENTS_COLLECTION_ID',
    );
    return null;
  }
  return {
    url: parsed,
    event,
    collectionId,
    tenantId: normalizeTenantId(setting('TENANT_ID') || DEFAULT_TENANT_ID),
    token: setting('TOKEN'),
  };
}

type Settings = NonNullable<ReturnType<typeof readSettings>>;

const digest = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);

/**
 * Throws only for a failure that may pass, so that core delivers the event
 * again. A refusal (blocked address, missing collection, unreadable page) is
 * logged and the cursor moves on.
 */
async function ingestChangedUrl(config: Settings, url: unknown): Promise<void> {
  if (typeof url !== 'string' || !url.trim()) {
    logger.warn('MCP event ignored: data.url is missing', { event: config.event });
    return;
  }
  // One replica at a time, so a new page is not stored twice (needs Redis).
  const lock = await acquireLockHandle(
    `rag:mcp-events:${digest(`${config.collectionId}\n${url}`)}`,
    240_000,
  );
  if (!lock) throw new Error('This URL is being ingested elsewhere');
  try {
    await ingestUrl(
      {
        collectionId: config.collectionId,
        url,
        bypassCache: true,
        // The URL comes from another service: only core's guarded fetch reads it.
        backendOverride: 'fetch',
      },
      { ...SYSTEM_ADMIN_ACTOR, tenantId: config.tenantId },
    );
  } catch (err) {
    if (!isPublicError(err) || err.status >= 500) throw err;
    logger.warn('MCP event URL was not ingested', {
      event: config.event,
      ...errorFields(err),
    });
  } finally {
    await lock.release().catch(() => undefined);
  }
}

/**
 * Starts the subscription in the background and returns at once; `null` when it
 * is off. An unreachable server is retried by core with backoff.
 */
export function startMcpEventsIngest(
  options: { initialBackoffMs?: number } = {},
): McpEventsIngest | null {
  const config = readSettings();
  if (!config) return null;

  const abort = new AbortController();
  const onError = (err: unknown) =>
    logger.warn('MCP event subscription failed; retrying', errorFields(err));
  const done = subscribeMcpEvents<{ url?: unknown }>({
    url: config.url,
    event: config.event,
    headers: config.token
      ? { authorization: `Bearer ${config.token}` }
      : undefined,
    // The administrator's server may be internal. Streams, unlike `safeFetch`.
    fetch: createGuardedFetch({
      egress: 'private',
      allowedPorts: [80, 443, ...(config.url.port ? [config.url.port] : [])],
    }),
    cursorStore: createSqlCursorStore({
      client: getCoreDbClient(),
      name: `rag:${digest(`${config.url.href}\n${config.event}\n${config.collectionId}`)}`,
      tenantId: config.tenantId,
    }),
    initialBackoffMs: options.initialBackoffMs ?? 5_000,
    signal: abort.signal,
    onEvent: (event) => ingestChangedUrl(config, event.data?.url),
    onError,
  }).catch(onError);

  return {
    stop: async () => {
      abort.abort();
      await done;
    },
  };
}
