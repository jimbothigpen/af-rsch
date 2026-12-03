import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  getDbBackend,
  getPgDb,
  getPgReadDb,
  getSqliteDb,
} from '../db/client';
import { apiKeys } from '../db/schema.sqlite';
import { apiKeysPg } from '../db/schema.pg';
import { dbRepo } from '../db/repository';
import { cacheDel, cacheGet, cacheSet, checkRateLimit } from '../cache';
import { getEnvBool } from '../config/env';
import { getAuthContext } from './session';
import { getOidcConfig } from './config';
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
  scopes: ApiKeyScope[];
  rateLimitRpm: number;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

export type PublicApiKey = Omit<ApiKeyRecord, 'keyHash'>;

const KEY_CACHE_TTL_SECONDS = 60;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;
const lastTouchedMap = new Map<string, number>();

export function generateApiKeyToken(): string {
  return `af_rsch_live_${crypto.randomBytes(24).toString('base64url')}`;
}

export function hashApiKey(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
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

  if (scopes.includes('admin') && actor.oidcEnabled && actor.role !== 'admin') {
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
  const keyPrefix = token.slice(0, 18);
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
  let rows: any[];
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    rows =
      (!actor.oidcEnabled || (actor.role === 'admin' && includeAllForAdmin))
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
      (!actor.oidcEnabled || (actor.role === 'admin' && includeAllForAdmin))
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
  const existing = await findById(id);
  if (!existing) throw new Error('API key not found');

  const isOwner = Boolean(
    existing.userId && actor.userId && existing.userId === actor.userId,
  );
  if (actor.oidcEnabled && actor.role !== 'admin' && !isOwner) {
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
  keyScopes: ApiKeyScope[],
  required?: ApiKeyScope[],
): { ok: true } | { ok: false; missing: ApiKeyScope } {
  if (!required || required.length === 0) return { ok: true };
  if (keyScopes.includes('admin')) return { ok: true };
  for (const s of required) {
    if (!keyScopes.includes(s)) {
      return { ok: false, missing: s };
    }
  }
  return { ok: true };
}

export type ApiKeyAuthResult =
  | {
      ok: true;
      apiKey: PublicApiKey;
      actor: RagActor;
    }
  | {
      ok: false;
      status: number;
      error: string;
      headers?: Record<string, string>;
    };

export async function authenticateApiKey(
  req: Request,
  requiredScopes?: ApiKeyScope[],
): Promise<ApiKeyAuthResult> {
  const token = extractApiKeyFromRequest(req);
  if (!token) {
    return { ok: false, status: 401, error: 'missing api key' };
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

  const scopeCheck = hasScopes(rec.scopes, requiredScopes);
  if (!scopeCheck.ok) {
    return {
      ok: false,
      status: 403,
      error: `missing scope: ${scopeCheck.missing}`,
    };
  }

  const rl = await checkRateLimit(
    `apikey:rl:${rec.id}`,
    rec.rateLimitRpm,
    60,
  );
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
        'X-RateLimit-Limit': String(rec.rateLimitRpm),
        'X-RateLimit-Remaining': '0',
      },
    };
  }

  // Resolve actor for collection ACL enforcement
  const oidcEnabled = getOidcConfig().enabled;
  let actor: RagActor = SYSTEM_ADMIN_ACTOR;
  if (oidcEnabled) {
    if (rec.userId) {
      const owner = await dbRepo.findUserById(rec.userId);
      actor = {
        userId: rec.userId,
        groups: owner?.groups || [],
        role: rec.scopes.includes('admin')
          ? 'admin'
          : owner?.role === 'admin'
            ? 'admin'
            : 'user',
        oidcEnabled: true,
      };
    } else {
      actor = {
        userId: null,
        groups: [],
        role: rec.scopes.includes('admin') ? 'admin' : 'user',
        oidcEnabled: true,
      };
    }
  }

  touchLastUsed(rec.id).catch(() => undefined);

  return {
    ok: true,
    apiKey: toPublicKey(rec),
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

  const apiKeyRequired = getEnvBool('API_KEY_REQUIRED', false);
  if (sessionCtx.oidcEnabled || apiKeyRequired) {
    return {
      ok: false,
      response: Response.json({ error: 'unauthorized' }, { status: 401 }),
    };
  }

  return { ok: true, actor: SYSTEM_ADMIN_ACTOR };
}
