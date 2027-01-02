import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
authenticateApiKey as coreAuthenticateApiKey,
createActor,
createApiKeyHandlers,
createDbApiKeyStore,
generateApiKey as coreGenerateApiKey,
getEnvAfKeysClient,
hashApiKey as coreHashApiKey,
keyPrefix as coreKeyPrefix,
normalizeTenantId,
parseBearer,
type Actor,
type AfKeysIntrospection,
type ApiKeyRecord as CoreApiKeyRecord,
type LocalUserRecord,
type LocalUsersHandlers,
} from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { getEnvInt } from '../config/env';
import {
  connectDb,
  getCoreDbClient,
  getDbBackend,
  getPgDb,
  getPgReadDb,
  getSqliteDb,
} from '../db/client';
import { apiKeys, users } from '../db/schema.sqlite';
import { apiKeysPg, usersPg } from '../db/schema.pg';
import { dbRepo } from '../db/repository';
import { checkRateLimit } from '../cache';
import { errorFields, logger } from '../logger';
import {
  getAuthContext,
  getLocalUsersHandlers,
  type AuthUser,
  type requireAuth,
} from './session';
import { getLocalUserStore } from './local';
import { actorFromAuth, SYSTEM_ADMIN_ACTOR } from '../rag/service';
import type { RagActor } from '../rag/types';

export const API_KEY_SCOPES = [
  'rsch:search:read',
  'rsch:research:run',
  'rsch:rag:read',
  'rsch:rag:write',
  'rsch:data:read',
  'rsch:data:write',
  'rsch:data:delete',
  'rsch:config:write',
  'rsch:admin',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Expands wildcard and composite rights to the effective rsch rights. */
export function expandScopes(scopes: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const scope of scopes) {
    const normalized = String(scope).trim();
    if (!normalized) continue;
    const isWildcard = normalized === 'rsch:*' || normalized === '*';
    if (isWildcard || normalized === 'rsch:admin') {
      expanded.add(normalized);
      for (const right of API_KEY_SCOPES) expanded.add(right);
    } else if (normalized === 'rsch:research:run') {
      expanded.add('rsch:research:run');
      expanded.add('rsch:search:read');
    } else if (normalized === 'rsch:rag:write') {
      expanded.add('rsch:rag:write');
      expanded.add('rsch:rag:read');
    } else {
      expanded.add(normalized);
    }
  }
  return [...expanded];
}

export const DEFAULT_USER_SCOPES: ApiKeyScope[] = [
  'rsch:search:read',
  'rsch:research:run',
  'rsch:rag:read',
  'rsch:rag:write',
  'rsch:data:read',
  'rsch:data:write',
  'rsch:data:delete',
];

export type ApiKeyRecord = {
  id: string;
  userId: string | null;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  rateLimitRpm: number;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  /** Tenant scope; defaults to `'default'`. */
  tenantId?: string;
};

export type PublicApiKey = Omit<ApiKeyRecord, 'keyHash'>;

const LAST_USED_TOUCH_INTERVAL_MS = 60_000;
const lastTouchedMap = new Map<string, number>();

export function generateApiKeyToken(): string {
  return coreGenerateApiKey('af_rsch').key;
}

export function hashApiKey(token: string): string {
  return coreHashApiKey(token);
}

function toPublicKey(rec: ApiKeyRecord): PublicApiKey {
  const pub: PublicApiKey & { keyHash?: string } = { ...rec };
  delete pub.keyHash;
  return pub;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNullableIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

type ApiKeyRow = {
  id: string;
  userId: string | null;
  createdBy?: string | null;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: unknown;
  rateLimitRpm: number | null;
  expiresAt: Date | string | null;
  lastUsedAt: Date | string | null;
  revokedAt: Date | string | null;
  createdAt: Date | string | null;
  tenantId?: string | null;
};

function mapKeyRow(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    userId: row.userId ?? row.createdBy ?? null,
    name: row.name,
    keyPrefix: row.keyPrefix,
    keyHash: row.keyHash,
    scopes: (Array.isArray(row.scopes) ? row.scopes : []) as ApiKeyScope[],
    rateLimitRpm: Number(row.rateLimitRpm ?? 60),
    expiresAt: toNullableIso(row.expiresAt),
    lastUsedAt: toNullableIso(row.lastUsedAt),
    revokedAt: toNullableIso(row.revokedAt),
    createdAt: toNullableIso(row.createdAt) ?? new Date().toISOString(),
    tenantId: normalizeTenantId(row.tenantId),
  };
}

async function resolveStoredUserId(
  actorUserId: string | null,
): Promise<{ userId: string | null; createdBy: string | null }> {
  if (!actorUserId) return { userId: null, createdBy: null };
  if (getDbBackend() === 'postgres') {
    if (!UUID_RE.test(actorUserId)) {
      return { userId: null, createdBy: actorUserId };
    }
    const db = getPgReadDb();
    const found = await db
      .select({ id: usersPg.id })
      .from(usersPg)
      .where(eq(usersPg.id, actorUserId))
      .limit(1);
    return found[0]
      ? { userId: actorUserId, createdBy: actorUserId }
      : { userId: null, createdBy: actorUserId };
  }
  const db = getSqliteDb();
  const found = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, actorUserId))
    .limit(1);
  return found[0]
    ? { userId: actorUserId, createdBy: actorUserId }
    : { userId: null, createdBy: actorUserId };
}

export function extractApiKeyFromRequest(req: Request): string | null {
  const bearer = parseBearer(req.headers.get('authorization'));
  if (bearer) return bearer;
  const xApiKey = (req.headers.get('x-api-key') || '').trim();
  if (xApiKey) return xApiKey;
  return null;
}

async function findByHash(keyHash: string): Promise<ApiKeyRecord | null> {
  await connectDb();
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select()
      .from(apiKeysPg)
      .where(eq(apiKeysPg.keyHash, keyHash))
      .limit(1);
    return rows[0] ? mapKeyRow(rows[0]) : null;
  }
  const db = getSqliteDb();
  const rows = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, keyHash))
    .limit(1);
  return rows[0] ? mapKeyRow(rows[0]) : null;
}

/** The key with this id, only if it belongs to the tenant. */
async function findById(
  id: string,
  tenantId: string,
): Promise<ApiKeyRecord | null> {
  await connectDb();
  if (getDbBackend() === 'postgres') {
    if (!UUID_RE.test(id)) return null;
    const db = getPgReadDb();
    const rows = await db
      .select()
      .from(apiKeysPg)
      .where(and(eq(apiKeysPg.id, id), eq(apiKeysPg.tenantId, tenantId)))
      .limit(1);
    return rows[0] ? mapKeyRow(rows[0]) : null;
  }
  const db = getSqliteDb();
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.id, id), eq(apiKeys.tenantId, tenantId)))
    .limit(1);
  return rows[0] ? mapKeyRow(rows[0]) : null;
}

async function touchLastUsed(id: string): Promise<void> {
  const nowMs = Date.now();
  const prev = lastTouchedMap.get(id) ?? 0;
  if (nowMs - prev < LAST_USED_TOUCH_INTERVAL_MS) return;
  lastTouchedMap.set(id, nowMs);

  const nowDate = new Date(nowMs);
  try {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(apiKeysPg)
        .set({ lastUsedAt: nowDate, updatedAt: nowDate })
        .where(eq(apiKeysPg.id, id));
    } else {
      const db = getSqliteDb();
      await db
        .update(apiKeys)
        .set({ lastUsedAt: nowDate, updatedAt: nowDate })
        .where(eq(apiKeys.id, id));
    }
  } catch {
    // non-fatal telemetry update
  }
}

export async function createApiKey(
  input: {
    name: string;
    scopes?: string[];
    rateLimitRpm?: number;
    expiresInDays?: number | null;
    expiresAt?: string | null;
  },
  actor: RagActor,
): Promise<{ apiKey: PublicApiKey; token: string }> {
  await connectDb();
  const name = (input.name || '').trim();
  if (!name) throw new Error('name required');

  const validSet = new Set<string>(API_KEY_SCOPES);
  const rawScopes =
    Array.isArray(input.scopes) && input.scopes.length > 0
      ? input.scopes
      : [...DEFAULT_USER_SCOPES];
  const scopes = Array.from(
    new Set(rawScopes.map((s) => String(s).trim()).filter((s) => validSet.has(s))),
  ) as ApiKeyScope[];

  if (scopes.length === 0) {
    throw new Error('at least one valid scope required');
  }

  if (
    (scopes.includes('rsch:admin') || scopes.includes('rsch:config:write')) &&
    actor.role !== 'admin'
  ) {
    throw new Error('Forbidden: admin scope requires admin role');
  }

  const rateLimitRpm = Math.max(
    1,
    Math.min(6000, Math.round(Number(input.rateLimitRpm) || 60)),
  );

  let expiresAt: string | null = null;
  if (input.expiresAt) {
    const parsed = new Date(input.expiresAt);
    if (Number.isNaN(parsed.getTime())) throw new Error('invalid expiresAt');
    expiresAt = parsed.toISOString();
  } else if (input.expiresInDays && Number(input.expiresInDays) > 0) {
    expiresAt = new Date(
      Date.now() + Math.round(Number(input.expiresInDays)) * 86400 * 1000,
    ).toISOString();
  }

  const token = generateApiKeyToken();
  const keyHash = hashApiKey(token);
  const keyPrefix = coreKeyPrefix(token, 18);
  const nowDate = new Date();
  const nowIso = nowDate.toISOString();
  const expiresDate = expiresAt ? new Date(expiresAt) : null;
  const { userId: storedUserId, createdBy } = await resolveStoredUserId(
    actor.userId,
  );
  const tenantId = normalizeTenantId(actor.tenantId);
  const id = crypto.randomUUID();

  const rec: ApiKeyRecord = {
    id,
    userId: actor.userId,
    name,
    keyPrefix,
    keyHash,
    scopes,
    rateLimitRpm,
    expiresAt,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: nowIso,
    tenantId,
  };

  const dbValues = {
    id,
    userId: storedUserId,
    name,
    keyPrefix,
    keyHash,
    scopes,
    rateLimitRpm,
    expiresAt: expiresDate,
    createdBy,
    hashKind: 'sha256',
    lastUsedAt: null,
    revokedAt: null,
    createdAt: nowDate,
    updatedAt: nowDate,
    tenantId,
  };

  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db.insert(apiKeysPg).values(dbValues);
  } else {
    const db = getSqliteDb();
    await db.insert(apiKeys).values(dbValues);
  }

  return {
    apiKey: toPublicKey(rec),
    token,
  };
}

/**
 * Core's key store on the service's database. Creating it also schedules core's
 * purge of local keys revoked or expired more than 7 days ago.
 */
function keyStore(tenantId?: string) {
  return createDbApiKeyStore(getCoreDbClient(), { service: 'af_rsch', tenantId });
}

/** Starts the purge of dead keys at service start, before any request. */
export async function startApiKeyPurge(): Promise<void> {
  await connectDb();
  keyStore();
}

type CoreKeyItem = Omit<PublicApiKey, 'keyPrefix' | 'rateLimitRpm' | 'tenantId'> & {
  prefix: string;
  rateLimitRpm: number | null;
};

/**
 * `GET /api/keys` by core's list handler (paging, search, dead keys left out),
 * answered with the service's key fields. `all=true` widens an admin's list to
 * the tenant; without it even an admin gets only their own keys.
 */
export async function listApiKeys(req: Request, actor: RagActor): Promise<Response> {
  await connectDb();
  const tenantId = normalizeTenantId(actor.tenantId);
  const all =
    actor.role === 'admin' && new URL(req.url).searchParams.get('all') === 'true';
  const res = await createApiKeyHandlers({
    // No roles or scopes: core would take an admin's as leave to list all keys.
    authenticate: () => ({
      subject: actor.userId ?? '',
      tenantId,
      authMethod: 'session',
    }),
    canManageAll: all,
    store: keyStore,
    onError: (error) => logger.error('Failed to list API keys', errorFields(error)),
  }).list(req);
  if (res.status === 503) {
    return apiError(500, 'internal_error', 'Failed to list API keys');
  }
  if (!res.ok) return res;
  const page = (await res.json()) as { items: CoreKeyItem[]; nextCursor: string | null };
  return Response.json({
    items: page.items.map(({ prefix, rateLimitRpm, ...item }): PublicApiKey => ({
      ...item,
      keyPrefix: prefix,
      rateLimitRpm: rateLimitRpm ?? 60,
      tenantId,
    })),
    nextCursor: page.nextCursor,
  });
}

export async function revokeOrDeleteApiKey(
  id: string,
  actor: RagActor,
  hardDelete = false,
): Promise<void> {
  await connectDb();
  const tenantId = normalizeTenantId(actor.tenantId);
  const existing = await findById(id, tenantId);
  if (!existing) throw new Error('API key not found');

  const isOwner = Boolean(
    existing.userId && actor.userId && existing.userId === actor.userId,
  );
  if (actor.role !== 'admin' && !isOwner) {
    throw new Error('Forbidden');
  }

  const nowDate = new Date();
  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    if (hardDelete) {
      await db.delete(apiKeysPg).where(and(eq(apiKeysPg.id, id), eq(apiKeysPg.tenantId, tenantId)));
    } else {
      await db
        .update(apiKeysPg)
        .set({ revokedAt: nowDate, updatedAt: nowDate })
        .where(and(eq(apiKeysPg.id, id), eq(apiKeysPg.tenantId, tenantId)));
    }
  } else {
    const db = getSqliteDb();
    if (hardDelete) {
      await db.delete(apiKeys).where(and(eq(apiKeys.id, id), eq(apiKeys.tenantId, tenantId)));
    } else {
      await db
        .update(apiKeys)
        .set({ revokedAt: nowDate, updatedAt: nowDate })
        .where(and(eq(apiKeys.id, id), eq(apiKeys.tenantId, tenantId)));
    }
  }
}

export function hasScopes(
  keyScopes: readonly string[],
  required?: readonly ApiKeyScope[],
): { ok: true } | { ok: false; missing: ApiKeyScope } {
  if (!required || required.length === 0) return { ok: true };
  const expandedScopes = expandScopes(keyScopes);
  if (expandedScopes.includes('rsch:admin')) return { ok: true };
  for (const s of required) {
    if (!expandedScopes.includes(s)) {
      return { ok: false, missing: s };
    }
  }
  return { ok: true };
}

export type ApiKeyAuthMethod = 'api_key' | 'af_keys';

export type ApiKeyAuthResult =
  | {
      ok: true;
      /** How the key was authenticated: local store vs af-keys introspection. */
      authMethod: ApiKeyAuthMethod;
      apiKey: PublicApiKey;
      actor: RagActor;
    }
  | {
      ok: false;
      status: number;
      error: string;
      headers?: Record<string, string>;
      /**
       * Central-key denials the MCP route forwards with their status: 503 and
       * 429 (af-keys unavailable or throttled), 403 (kill-switch or bound user
       * disabled). Local-key failures and revoked keys never set it.
       */
      fromIntrospection?: true;
    };

function resolveCentralKeyRateLimitRpm(local?: ApiKeyRecord | null): number {
  const raw =
    local?.rateLimitRpm && local.rateLimitRpm > 0
      ? local.rateLimitRpm
      : getEnvInt('AF_RSCH_CENTRAL_KEY_DEFAULT_RPM', 60);
  return Math.max(1, Math.min(6000, Math.round(raw || 60)));
}

async function enforceApiKeyRateLimit(
  keyId: string,
  rateLimitRpm: number,
): Promise<ApiKeyAuthResult | null> {
  const rl = await checkRateLimit(`apikey:rl:${keyId}`, rateLimitRpm, 60);
  if (!rl.allowed) {
    const retryAfter = Math.max(
      1,
      Math.ceil((rl.resetAtMs - Date.now()) / 1000),
    );
    return {
      ok: false,
      status: 429,
      error: 'rate limit exceeded',
      headers: {
        'Retry-After': String(retryAfter),
        'X-RateLimit-Limit': String(rateLimitRpm),
        'X-RateLimit-Remaining': '0',
      },
    };
  }
  return null;
}

type StoredKey = {
  row: ApiKeyRecord;
  /** The bound local user; `null` when unbound or not a local user. */
  owner: LocalUserRecord | null;
};

/** The stored row for a key hash, with its owner looked up in the row's tenant. */
async function findStoredKey(keyHash: string): Promise<StoredKey | null> {
  const row = await findByHash(keyHash);
  if (!row) return null;
  const users = row.userId ? await getLocalUserStore() : null;
  const owner =
    row.userId && users?.findById
      ? await users.findById(row.userId, normalizeTenantId(row.tenantId))
      : null;
  return { row, owner };
}

function toCoreRecord({ row, owner }: StoredKey): CoreApiKeyRecord {
  // No `rateLimitRpm`: the limit applies after the scope check, so a request
  // without the scope is a 403 and does not count against the key.
  return {
    id: row.id,
    keyHash: row.keyHash,
    keyPrefix: row.keyPrefix,
    userId: row.userId,
    grants: row.scopes,
    tenantId: row.tenantId,
    revokedAt: row.revokedAt,
    expiresAt: row.expiresAt,
    ownerActive: owner ? owner.isActive : null,
  };
}

const withoutAdminScopes = (scopes: readonly string[]) =>
  scopes.filter(
    (s) =>
      s !== 'rsch:admin' &&
      s !== 'rsch:config:write' &&
      s !== 'rsch:*' &&
      s !== '*',
  );

export async function authenticateApiKey(
  req: Request,
  requiredScopes?: ApiKeyScope[],
): Promise<ApiKeyAuthResult> {
  const token = extractApiKeyFromRequest(req);
  if (!token) {
    return { ok: false, status: 401, error: 'missing api key' };
  }

  // Core keeps one client per configuration, so its answers are remembered
  // until the af-keys settings change.
  const client = getEnvAfKeysClient(undefined, { service: 'af-rsch' });
  let central: AfKeysIntrospection | undefined;
  let stored: StoredKey | null = null;

  const result = await coreAuthenticateApiKey(req, {
    service: 'af-rsch',
    headers: ['bearer', 'x-api-key'],
    // Any stored hash is a local key, whatever prefix it was issued with. An
    // `af_live_*` token core does not take for a central key is never one.
    localKeyPrefixes: token.startsWith('af_live_') ? [] : [token],
    // Local rows extend central grants.
    grantMode: 'additive',
    afKeys: client && {
      introspect: async (key, options) =>
        (central = await client.introspect(key, options)),
    },
    store: {
      findByHash: async (keyHash) => {
        const found = await findStoredKey(keyHash);
        if (!found) return null;
        // af-keys may place the key in another tenant than the stored row.
        // Only the row's refusals (revoked, expired, owner) then count.
        if (
          central?.tenantId !== undefined &&
          normalizeTenantId(central.tenantId) !== found.row.tenantId
        ) {
          return { ...toCoreRecord(found), grants: [] };
        }
        stored = found;
        return toCoreRecord(found);
      },
    },
  });
  // Assigned inside the callback above, which control flow analysis misses.
  const { row, owner } = (stored as StoredKey | null) ?? {
    row: null,
    owner: null,
  };
  const isCentral = central !== undefined;

  if (!result.ok) {
    if (result.reason === 'owner_inactive') {
      return {
        ok: false,
        status: 403,
        error: 'user account is disabled',
        ...(isCentral ? { fromIntrospection: true as const } : {}),
      };
    }
    if (result.status === 503 || result.status === 429 || result.status === 403) {
      return {
        ok: false,
        status: result.status,
        error:
          result.status === 403
            ? 'api key disabled by central kill-switch'
            : result.message,
        headers:
          result.retryAfter !== undefined
            ? { 'Retry-After': String(result.retryAfter) }
            : undefined,
        fromIntrospection: true,
      };
    }
    // A refusal by af-keys itself stays a plain invalid key.
    const refusedByRow = !central || central.active;
    const error =
      refusedByRow && result.reason === 'expired'
        ? 'api key expired'
        : refusedByRow && result.reason === 'revoked'
          ? 'api key revoked'
          : 'invalid api key';
    return { ok: false, status: 401, error };
  }

  let rawScopes = [...new Set([...result.grants, ...result.scopes])];
  let dbOwner: Awaited<ReturnType<typeof dbRepo.findUserById>> = null;
  if (row?.userId) {
    // A central key takes its groups from the database user; a local key only
    // needs that record when the owner is not a local user.
    if (isCentral || !owner) {
      dbOwner = await dbRepo.findUserById(row.userId);
    }
    // A user of another tenant lends the key neither groups nor admin rights.
    const foreignOwner =
      dbOwner !== null &&
      normalizeTenantId(dbOwner.tenantId) !== result.tenantId;
    if (foreignOwner) dbOwner = null;
    const ownerRole = owner?.role ?? (isCentral ? undefined : dbOwner?.role);
    if (foreignOwner || (ownerRole && ownerRole !== 'admin')) {
      rawScopes = withoutAdminScopes(rawScopes);
    }
  }

  const scopes = expandScopes(rawScopes);

  const scopeCheck = hasScopes(scopes, requiredScopes);
  if (!scopeCheck.ok) {
    return {
      ok: false,
      status: 403,
      error: `missing scope: ${scopeCheck.missing}`,
    };
  }

  const keyId =
    row?.id ?? `af_keys:${result.subject ?? hashApiKey(token)}`;
  const rateLimitRpm = isCentral
    ? resolveCentralKeyRateLimitRpm(row)
    : row!.rateLimitRpm;
  const rlFailure = await enforceApiKeyRateLimit(keyId, rateLimitRpm);
  if (rlFailure) return rlFailure;

  // Groups let group-visibility RAG collections admit the key. They come from
  // the bound user; an unbound key has none.
  const userId = row?.userId ?? null;
  const groups =
    !isCentral && owner
      ? owner.role === 'admin'
        ? ['local-admins']
        : []
      : (dbOwner?.groups ?? []);

  // API keys retain their own scopes and roles regardless of whether OIDC is
  // enabled. An OIDC-off deployment must never promote a scoped key to admin.
  const actor: RagActor = {
    userId,
    subject:
      userId ?? (isCentral ? result.subject : undefined) ?? `key:${keyId}`,
    keyId,
    scopes,
    groups,
    role: scopes.includes('rsch:admin') ? 'admin' : 'user',
    oidcEnabled: true,
    tenantId: result.tenantId,
  };

  const apiKey: PublicApiKey = isCentral
    ? {
        id: keyId,
        userId,
        name: row?.name ?? 'af-keys',
        keyPrefix: coreKeyPrefix(token, 18),
        scopes,
        rateLimitRpm,
        expiresAt: central?.expiresAt ?? row?.expiresAt ?? null,
        lastUsedAt: row?.lastUsedAt ?? null,
        revokedAt: null,
        createdAt: row?.createdAt ?? new Date().toISOString(),
        tenantId: result.tenantId,
      }
    : { ...toPublicKey(row!), scopes };

  if (row) {
    touchLastUsed(row.id).catch(() => undefined);
  }

  return { ok: true, authMethod: result.authMethod, apiKey, actor };
}

function mapApiKeyErrorCode(status: number, message: string): string {
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'introspection_unavailable';
  if (status === 403) {
    return message === 'user account is disabled'
      ? 'account_disabled'
      : 'forbidden';
  }
  if (message === 'missing api key') return 'missing_token';
  if (message === 'api key expired') return 'expired';
  if (message === 'api key revoked') return 'revoked';
  if (message === 'invalid api key') return 'invalid_token';
  return 'unauthorized';
}

export async function requireApiKeyOrSession(
  req: Request,
  requiredScopes?: ApiKeyScope[],
): Promise<
  | { ok: true; actor: RagActor; apiKey?: PublicApiKey }
  | { ok: false; response: Response }
> {
  const token = extractApiKeyFromRequest(req);
  if (token) {
    const res = await authenticateApiKey(req, requiredScopes);
    if (!res.ok) {
      return {
        ok: false,
        response: apiError(
          res.status,
          mapApiKeyErrorCode(res.status, res.error),
          res.error,
          { headers: res.headers },
        ),
      };
    }
    return { ok: true, actor: res.actor, apiKey: res.apiKey };
  }

  const sessionCtx = await getAuthContext(req);
  if (sessionCtx.authenticated && sessionCtx.user) {
    return {
      ok: true,
      actor: actorFromAuth({
        user: sessionCtx.user,
        oidcEnabled: sessionCtx.oidcEnabled,
      }),
    };
  }

  if (sessionCtx.openDev) {
    return { ok: true, actor: SYSTEM_ADMIN_ACTOR };
  }

  return {
    ok: false,
    response: apiError(401, 'unauthorized', 'Unauthorized'),
  };
}

/**
 * Resolves local-user route handlers, authenticating `rsch:admin` API keys
 * when an API key header is present and preserving browser session auth
 * otherwise.
 */
export async function resolveLocalUsersHandlers(
  request: Request,
): Promise<
  | { ok: true; handlers: LocalUsersHandlers }
  | { ok: false; response: Response }
> {
  const token = extractApiKeyFromRequest(request);
  let authenticate: ((req: Request) => Actor) | undefined;

  if (token) {
    const auth = await requireApiKeyOrSession(request, ['rsch:admin']);
    if (!auth.ok) return auth;
    const actor = createActor({
      subject: auth.actor.subject ?? undefined,
      tenantId: auth.actor.tenantId,
      authMethod: 'api_key',
      roles: auth.actor.role === 'admin' ? ['admin'] : [],
      scopes: auth.actor.scopes ? [...auth.actor.scopes] : undefined,
    });
    authenticate = () => actor;
  }

  const handlers = await getLocalUsersHandlers(process.env, { authenticate });
  if (!handlers) {
    return {
      ok: false,
      response: apiError(
        503,
        'local_users_unavailable',
        'Local user store is not available',
      ),
    };
  }
  return { ok: true, handlers };
}

/**
 * Guards a route for an `rsch:admin` API key or a browser session. A request
 * with an API key header is judged by the key alone; any other goes to
 * `requireSession` (`requireAuth` or `requireAdmin`).
 */
export async function requireSessionOrAdminKey(
  req: Request,
  requireSession: typeof requireAuth,
): Promise<
  | {
      ok: true;
      user: AuthUser | null;
      actor: RagActor;
      /** For the audit trail. */
      authMethod: 'api_key' | 'oidc_session' | 'local';
    }
  | { ok: false; response: Response }
> {
  if (!extractApiKeyFromRequest(req)) {
    const session = await requireSession(req);
    if (!session.ok) return session;
    return {
      ok: true,
      user: session.user,
      actor: actorFromAuth(session),
      authMethod: session.oidcEnabled ? 'oidc_session' : 'local',
    };
  }

  const auth = await requireApiKeyOrSession(req, ['rsch:admin']);
  if (!auth.ok) return auth;
  const { actor } = auth;
  const id = actor.subject!;
  return {
    ok: true,
    actor,
    authMethod: 'api_key',
    user: {
      id,
      username: id,
      email: null,
      name: null,
      groups: actor.groups,
      role: actor.role,
      preferences: {},
      personalization: {},
      tenantId: normalizeTenantId(actor.tenantId),
    },
  };
}
