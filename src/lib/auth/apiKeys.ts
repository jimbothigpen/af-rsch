import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
afKeysIntrospectionFailure,
generateApiKey as coreGenerateApiKey,
getEnvAfKeysClient,
hashApiKey as coreHashApiKey,
keyPrefix as coreKeyPrefix,
normalizeTenantId,
} from '@agent-fabric/core/auth';
import {
  connectDb,
  getDbBackend,
  getPgDb,
  getPgReadDb,
  getSqliteDb,
} from '../db/client';
import { apiKeys } from '../db/schema.sqlite';
import { apiKeysPg } from '../db/schema.pg';
import { dbRepo } from '../db/repository';
import { cacheDel, cacheGet, cacheSet, checkRateLimit } from '../cache';
import { getAuthContext } from './session';
import { getOidcConfig } from './config';
import { getLocalUserStore } from './local';
import { actorFromAuth, SYSTEM_ADMIN_ACTOR } from '../rag/service';
import type { RagActor } from '../rag/types';

export const API_KEY_SCOPES = [
  'search',
  'scrape',
  'rag:read',
  'rag:write',
  'openai',
  'a2a',
  'agui',
  'admin',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

const CANONICAL_SCOPE_EXPANSIONS: Readonly<Record<string, readonly ApiKeyScope[]>> = {
  'rsch:search:read': ['search', 'scrape'],
  'rsch:research:run': ['search', 'scrape', 'agui', 'a2a', 'openai'],
  'rsch:rag:read': ['rag:read'],
  'rsch:rag:write': ['rag:write', 'rag:read'],
  'rsch:config:write': ['admin'],
};

/** Expands af-keys canonical grants to the legacy scopes enforced by af-rsch. */
export function expandScopes(scopes: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const scope of scopes) {
    const normalized = String(scope).trim();
    if (!normalized) continue;
    const canonical = CANONICAL_SCOPE_EXPANSIONS[normalized];
    const isWildcard = normalized === 'rsch:*' || normalized === '*';
    if (isWildcard || normalized === 'admin' || canonical?.includes('admin')) {
      // `admin` and admin-granting canonical scopes (e.g. `rsch:config:write`)
      // as well as the wildcards expand to every scope, so `hasScopes` and
      // `createMcpHandler`'s literal `auth.scopes.includes(scope)` agree.
      expanded.add(normalized);
      for (const legacyScope of API_KEY_SCOPES) expanded.add(legacyScope);
    } else {
      expanded.add(normalized);
    }
    for (const legacyScope of canonical ?? []) {
      expanded.add(legacyScope);
    }
  }
  return [...expanded];
}

export const DEFAULT_USER_SCOPES: ApiKeyScope[] = [
  'search',
  'scrape',
  'rag:read',
  'rag:write',
  'openai',
  'a2a',
  'agui',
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

const KEY_CACHE_TTL_SECONDS = 60;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;
const lastTouchedMap = new Map<string, number>();

export function generateApiKeyToken(): string {
  return coreGenerateApiKey('af_rsch').key;
}

export function hashApiKey(token: string): string {
  return coreHashApiKey(token);
}

function toPublicKey(rec: ApiKeyRecord): PublicApiKey {
  const { keyHash: _omit, ...pub } = rec;
  return pub;
}

function mapKeyRow(row: any): ApiKeyRecord {
  return {
    id: row.id,
    userId: row.userId ?? null,
    name: row.name,
    keyPrefix: row.keyPrefix,
    keyHash: row.keyHash,
    scopes: (Array.isArray(row.scopes) ? row.scopes : []) as ApiKeyScope[],
    rateLimitRpm: Number(row.rateLimitRpm ?? 60),
    expiresAt: row.expiresAt ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
    revokedAt: row.revokedAt ?? null,
    createdAt: row.createdAt,
    tenantId: normalizeTenantId(row.tenantId),
  };
}

function keyCacheKey(keyHash: string): string {
  return `apikey:hash:${keyHash}`;
}

export function extractApiKeyFromRequest(req: Request): string | null {
  const authHeader = req.headers.get('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const xApiKey = (req.headers.get('x-api-key') || '').trim();
  if (xApiKey) return xApiKey;
  return null;
}

async function findByHash(keyHash: string): Promise<ApiKeyRecord | null> {
  await connectDb();
  const cached = await cacheGet<ApiKeyRecord>(keyCacheKey(keyHash));
  if (cached && cached.id) return cached;

  let rec: ApiKeyRecord | null = null;
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select()
      .from(apiKeysPg)
      .where(eq(apiKeysPg.keyHash, keyHash))
      .limit(1);
    rec = rows[0] ? mapKeyRow(rows[0]) : null;
  } else {
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, keyHash))
      .limit(1);
    rec = rows[0] ? mapKeyRow(rows[0]) : null;
  }

  if (rec) {
    await cacheSet(keyCacheKey(keyHash), rec, KEY_CACHE_TTL_SECONDS);
  }
  return rec;
}

async function findById(id: string): Promise<ApiKeyRecord | null> {
  await connectDb();
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select()
      .from(apiKeysPg)
      .where(eq(apiKeysPg.id, id))
      .limit(1);
    return rows[0] ? mapKeyRow(rows[0]) : null;
  }
  const db = getSqliteDb();
  const rows = await db
    .select()
    .from(apiKeys)
    .where(eq(apiKeys.id, id))
    .limit(1);
  return rows[0] ? mapKeyRow(rows[0]) : null;
}

async function touchLastUsed(id: string): Promise<void> {
  const nowMs = Date.now();
  const prev = lastTouchedMap.get(id) ?? 0;
  if (nowMs - prev < LAST_USED_TOUCH_INTERVAL_MS) return;
  lastTouchedMap.set(id, nowMs);

  const nowIso = new Date(nowMs).toISOString();
  try {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(apiKeysPg)
        .set({ lastUsedAt: nowIso })
        .where(eq(apiKeysPg.id, id));
    } else {
      const db = getSqliteDb();
      await db
        .update(apiKeys)
        .set({ lastUsedAt: nowIso })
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

  if (scopes.includes('admin') && actor.role !== 'admin') {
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
  const nowIso = new Date().toISOString();

  const rec: ApiKeyRecord = {
    id: crypto.randomUUID(),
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
    tenantId: normalizeTenantId(actor.tenantId),
  };

  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db.insert(apiKeysPg).values(rec);
  } else {
    const db = getSqliteDb();
    await db.insert(apiKeys).values(rec);
  }

  return {
    apiKey: toPublicKey(rec),
    token,
  };
}

export async function listApiKeys(
  actor: RagActor,
  includeAllForAdmin = false,
): Promise<PublicApiKey[]> {
  await connectDb();
  let rows: any[];
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    rows =
      (actor.role === 'admin' && includeAllForAdmin)
        ? await db.select().from(apiKeysPg).orderBy(desc(apiKeysPg.createdAt))
        : actor.userId
          ? await db
              .select()
              .from(apiKeysPg)
              .where(eq(apiKeysPg.userId, actor.userId))
              .orderBy(desc(apiKeysPg.createdAt))
          : [];
  } else {
    const db = getSqliteDb();
    rows =
      (actor.role === 'admin' && includeAllForAdmin)
        ? await db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt))
        : actor.userId
          ? await db
              .select()
              .from(apiKeys)
              .where(eq(apiKeys.userId, actor.userId))
              .orderBy(desc(apiKeys.createdAt))
          : [];
  }

  return rows.map((r) => toPublicKey(mapKeyRow(r)));
}

export async function revokeOrDeleteApiKey(
  id: string,
  actor: RagActor,
  hardDelete = false,
): Promise<void> {
  await connectDb();
  const existing = await findById(id);
  if (!existing) throw new Error('API key not found');

  const isOwner = Boolean(
    existing.userId && actor.userId && existing.userId === actor.userId,
  );
  if (actor.role !== 'admin' && !isOwner) {
    throw new Error('Forbidden');
  }

  const nowIso = new Date().toISOString();
  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    if (hardDelete) {
      await db.delete(apiKeysPg).where(eq(apiKeysPg.id, id));
    } else {
      await db
        .update(apiKeysPg)
        .set({ revokedAt: nowIso })
        .where(eq(apiKeysPg.id, id));
    }
  } else {
    const db = getSqliteDb();
    if (hardDelete) {
      await db.delete(apiKeys).where(eq(apiKeys.id, id));
    } else {
      await db
        .update(apiKeys)
        .set({ revokedAt: nowIso })
        .where(eq(apiKeys.id, id));
    }
  }

  await cacheDel(keyCacheKey(existing.keyHash));
}

export function hasScopes(
  keyScopes: readonly string[],
  required?: readonly ApiKeyScope[],
): { ok: true } | { ok: false; missing: ApiKeyScope } {
  if (!required || required.length === 0) return { ok: true };
  const expandedScopes = expandScopes(keyScopes);
  if (expandedScopes.includes('admin')) return { ok: true };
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

const AF_CENTRAL_KEY_PREFIX = 'af_live_';

function resolveCentralKeyRateLimitRpm(local?: ApiKeyRecord | null): number {
  const raw =
    local?.rateLimitRpm && local.rateLimitRpm > 0
      ? local.rateLimitRpm
      : Number(process.env.AF_CENTRAL_KEY_DEFAULT_RPM || 60);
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

/**
* Authenticates an `af_live_*` bearer token by introspecting it against
* af-keys. A central revocation or kill-switch always wins, even when local
* grants exist. Central scopes/grants are merged with any additive local
* grants persisted on `api_keys`.
*/
async function authenticateCentralApiKey(
  token: string,
  requiredScopes?: ApiKeyScope[],
): Promise<ApiKeyAuthResult> {
  const client = getEnvAfKeysClient(undefined, { service: 'af-rsch' });
  if (!client) {
    return { ok: false, status: 401, error: 'invalid api key' };
  }

  const introspection = await client.introspect(token);

  // af-keys unavailable or throttled is not a bad credential: 503 or 429 with
  // Retry-After so clients retry, never 401.
  const introspectionFailure = afKeysIntrospectionFailure(introspection);
  if (
    introspectionFailure &&
    (introspectionFailure.status === 503 || introspectionFailure.status === 429)
  ) {
    return {
      ok: false,
      status: introspectionFailure.status,
      error: introspectionFailure.message,
      headers:
        introspectionFailure.retryAfter !== undefined
          ? { 'Retry-After': String(introspectionFailure.retryAfter) }
          : undefined,
      fromIntrospection: true,
    };
  }

  // Central kill-switch always wins — check before consulting local grants.
  if (introspection.killSwitch) {
    return {
      ok: false,
      status: 403,
      error: 'api key disabled by central kill-switch',
      fromIntrospection: true,
    };
  }
  if (!introspection.active) {
    return { ok: false, status: 401, error: 'invalid api key' };
  }

  const local = await findByHash(hashApiKey(token));
  if (local?.revokedAt) {
    return { ok: false, status: 401, error: 'api key revoked' };
  }

  const centralGrants = [
    ...(introspection.grants ?? []),
    ...(introspection.scopes ?? []),
  ];
  let rawScopes = Array.from(
    new Set([...centralGrants, ...(local?.scopes ?? [])]),
  );

  if (local?.userId) {
    const localStore = await getLocalUserStore();
    const localUser = localStore?.findById
      ? await localStore.findById(local.userId, normalizeTenantId(introspection.tenantId ?? local.tenantId))
      : null;
    if (localUser) {
      if (!localUser.isActive) {
        return {
          ok: false,
          status: 403,
          error: 'user account is disabled',
          fromIntrospection: true,
        };
      }
      if (localUser.role !== 'admin') {
        rawScopes = rawScopes.filter(
          (s) =>
            s !== 'admin' &&
            s !== 'rsch:config:write' &&
            s !== 'rsch:*' &&
            s !== '*',
        );
      }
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

  const tenantId = normalizeTenantId(
    introspection.tenantId ?? local?.tenantId,
  );

  const keyId =
    local?.id ?? `af_keys:${introspection.subject ?? hashApiKey(token)}`;

  const rateLimitRpm = resolveCentralKeyRateLimitRpm(local);
  const rlFailure = await enforceApiKeyRateLimit(keyId, rateLimitRpm);
  if (rlFailure) return rlFailure;

  // Propagate groups so group-visibility RAG collections admit matching
  // agents. The af-keys client normalizes introspection responses to a fixed
  // shape without group claims, so groups come from the bound local user
  // record; fail closed to `[]` when the key is not bound to a user.
  const userId = local?.userId ?? null;
  let boundUserGroups: string[] = [];
  if (userId) {
    const userRec = await dbRepo.findUserById(userId);
    boundUserGroups = userRec?.groups ?? [];
  }

  const actor: RagActor = {
    userId,
    subject: userId ?? introspection.subject ?? `key:${keyId}`,
    keyId,
    scopes,
    groups: boundUserGroups,
    role: scopes.includes('admin') ? 'admin' : 'user',
    oidcEnabled: true,
    tenantId,
  };

  const apiKey: PublicApiKey = {
    id: keyId,
    userId: local?.userId ?? null,
    name: local?.name ?? 'af-keys',
    keyPrefix: coreKeyPrefix(token, 18),
    scopes,
    rateLimitRpm,
    expiresAt: introspection.expiresAt ?? local?.expiresAt ?? null,
    lastUsedAt: local?.lastUsedAt ?? null,
    revokedAt: null,
    createdAt: local?.createdAt ?? new Date().toISOString(),
    tenantId,
  };

  if (local) {
    touchLastUsed(local.id).catch(() => undefined);
  }

  return { ok: true, authMethod: 'af_keys', apiKey, actor };
}

export async function authenticateApiKey(
  req: Request,
  requiredScopes?: ApiKeyScope[],
): Promise<ApiKeyAuthResult> {
  const token = extractApiKeyFromRequest(req);
  if (!token) {
    return { ok: false, status: 401, error: 'missing api key' };
  }

  if (token.startsWith(AF_CENTRAL_KEY_PREFIX)) {
    return authenticateCentralApiKey(token, requiredScopes);
  }

  const hash = hashApiKey(token);
  const rec = await findByHash(hash);
  if (!rec) {
    return { ok: false, status: 401, error: 'invalid api key' };
  }

  if (rec.revokedAt) {
    return { ok: false, status: 401, error: 'api key revoked' };
  }

  if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 401, error: 'api key expired' };
  }

  let rawScopes: string[] = [...rec.scopes];
  let localUserGroups: string[] | null = null;
  let owner: Awaited<ReturnType<typeof dbRepo.findUserById>> = null;
  const stripAdminScopes = (scopesList: string[]) =>
    scopesList.filter(
      (s) =>
        s !== 'admin' &&
        s !== 'rsch:config:write' &&
        s !== 'rsch:*' &&
        s !== '*',
    );
  if (rec.userId) {
    const localStore = await getLocalUserStore();
    const localUser = localStore?.findById
      ? await localStore.findById(rec.userId, normalizeTenantId(rec.tenantId))
      : null;
    if (localUser) {
      if (!localUser.isActive) {
        return { ok: false, status: 403, error: 'user account is disabled' };
      }
      if (localUser.role !== 'admin') {
        rawScopes = stripAdminScopes(rawScopes);
      }
      localUserGroups = localUser.role === 'admin' ? ['local-admins'] : [];
    } else {
      owner = await dbRepo.findUserById(rec.userId);
      if (owner && owner.role !== 'admin') {
        rawScopes = stripAdminScopes(rawScopes);
      }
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

  const rlFailure = await enforceApiKeyRateLimit(rec.id, rec.rateLimitRpm);
  if (rlFailure) return rlFailure;

  // API keys retain their own scopes and roles regardless of whether OIDC is
  // enabled. An OIDC-off deployment must never promote a scoped key to admin.
  let actor: RagActor;
  if (rec.userId) {
    actor = {
      userId: rec.userId,
      subject: rec.userId,
      keyId: rec.id,
      scopes,
      groups: localUserGroups ?? owner?.groups ?? [],
      role: scopes.includes('admin') ? 'admin' : 'user',
      oidcEnabled: true,
      tenantId: normalizeTenantId(rec.tenantId),
    };
  } else {
    actor = {
      userId: null,
      subject: `key:${rec.id}`,
      keyId: rec.id,
      scopes,
      groups: [],
      role: scopes.includes('admin') ? 'admin' : 'user',
      oidcEnabled: true,
      tenantId: normalizeTenantId(rec.tenantId),
    };
  }

  touchLastUsed(rec.id).catch(() => undefined);

  return {
    ok: true,
    authMethod: 'api_key',
    apiKey: { ...toPublicKey(rec), scopes },
    actor,
  };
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
        response: Response.json(
          { error: res.error },
          { status: res.status, headers: res.headers },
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
    response: Response.json({ error: 'unauthorized' }, { status: 401 }),
  };
}
