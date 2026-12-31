import { createActor } from '@agent-fabric/core/auth';
import { createInfraSettingsRoutes } from '@agent-fabric/core/config';
import { createDbClient, findSslAddressParams } from '@agent-fabric/core/db';
import type { ConnectionOptions } from 'node:tls';
import { logAuditEvent, type AuditEvent } from '@/lib/audit/logger';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getOidcConfig } from '@/lib/auth/config';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { checkRedisHealth, testRedisConfig } from '@/lib/cache';
import {
  BootstrapConfig,
  BootstrapPostgresConfig,
  BootstrapRedisConfig,
  BootstrapS3Config,
  getBootstrapConfig,
  getRedactedBootstrapConfig,
  isInfraConfigLocked,
  saveBootstrapConfig,
} from '@/lib/config/bootstrap';
import { isRedactedSecret } from '@/lib/config/secrets';
import { dbRepo } from '@/lib/db';
import { createPgPoolConfig } from '@/lib/db/client';
import { errorFields, logger } from '@/lib/logger';
import { getBlobStorage, testS3Config } from '@/lib/storage';

const RESOURCE = '/api/infra-settings';

/**
 * The part without its masked values, so the stored ones are kept. Core also
 * masks addresses that carry a user or password, under names such as `url`.
 */
function withoutMasked(part: unknown): Record<string, unknown> {
  if (!part || typeof part !== 'object') return {};
  return Object.fromEntries(
    Object.entries(part).filter(([, value]) => !isRedactedSecret(value)),
  );
}

/**
 * The `postgres` part to save. Core's panel calls it `database` and sends both,
 * so only what differs from the stored values counts from `database`.
 */
function postgresPart(body: Record<string, unknown>): Record<string, unknown> {
  const shown = getRedactedBootstrapConfig().postgres as unknown as Record<
    string,
    unknown
  >;
  const edited = Object.entries(withoutMasked(body.database)).filter(
    ([key, value]) => value !== shown[key],
  );
  return { ...withoutMasked(body.postgres), ...Object.fromEntries(edited) };
}

/** Connects once with the given settings, apart from the service's own pool. */
async function testPostgres(config: BootstrapPostgresConfig) {
  const start = Date.now();
  try {
    const { connectionString, ssl } = createPgPoolConfig(config, false);
    const url = connectionString!;
    const client = await createDbClient({
      backend: 'postgres',
      // Only what was typed counts, not the service's `DB_*` variables.
      env: {} as NodeJS.ProcessEnv,
      databaseUrl: url,
      useReadReplica: false,
      assertHa: false,
      pool: {
        max: 1,
        connectTimeoutMs: 5000,
        // SSL parameters in the address decide for themselves.
        ...(findSslAddressParams(url).length
          ? {}
          : { ssl: ssl as boolean | ConnectionOptions }),
      },
    });
    if (client.backend !== 'postgres') throw new Error('Not a PostgreSQL client');
    try {
      const verRes = await client.pool.query('SELECT version() AS version');
      const extRes = await client.pool.query(
        "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'pg_trgm')",
      );
      return {
        ok: true,
        latencyMs: Date.now() - start,
        version: verRes.rows[0]?.version,
        extensions: Object.fromEntries(
          extRes.rows.map((r) => [r.extname, r.extversion]),
        ),
      };
    } finally {
      await client.close().catch(() => undefined);
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Core's infrastructure settings routes with this service's parts. */
export function handleInfraSettingsRequest(
  request: Request,
): Promise<Response> {
  let audit: Omit<AuditEvent, 'outcome' | 'summary'> | undefined;
  return createInfraSettingsRoutes({
    basePath: RESOURCE,
    // Admins and `rsch:config:write` keys; core itself only knows admins.
    authorize: async (req) => {
      const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
      if (!auth.ok) return auth.response;
      const { actor, apiKey } = auth;
      if (!apiKey && actor.role !== 'admin') return false;
      const authMethod = apiKey
        ? 'api_key'
        : actor.oidcEnabled
          ? 'oidc_session'
          : 'local';
      const subject = actor.userId ?? actor.subject ?? undefined;
      audit = {
        actor: subject,
        authMethod,
        resource: RESOURCE,
        action: 'infra_config.update',
        tenantId: actor.tenantId,
      };
      return createActor({
        subject,
        tenantId: actor.tenantId,
        roles: ['admin'],
        authMethod,
      });
    },
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
    // Core reads only the literal `true`; the service also takes `1` and `yes`.
    env: {
      INFRA_CONFIG_LOCKED: String(isInfraConfigLocked()),
    } as unknown as NodeJS.ProcessEnv,
    // Core's panel reads the database group under `database`.
    getConfig: () => {
      const config = getRedactedBootstrapConfig();
      return { ...config, database: config.postgres };
    },
    saveConfig: (body) => {
      const parts = { ...body };
      delete parts.database;
      saveBootstrapConfig({
        ...parts,
        postgres: postgresPart(body),
        redis: withoutMasked(body.redis),
        s3: withoutMasked(body.s3),
      } as unknown as Partial<BootstrapConfig>);
    },
    healthCheck: async () => {
      const [database, redis, storage] = await Promise.all([
        dbRepo.healthCheck(),
        checkRedisHealth(),
        getBlobStorage().healthCheck(),
      ]);
      return { database, redis, storage };
    },
    testTarget: (target, config) => {
      const current = getBootstrapConfig();
      const merged = { ...current[target], ...withoutMasked(config) };
      if (target === 'postgres') {
        return testPostgres(merged as BootstrapPostgresConfig);
      }
      if (target === 'redis') {
        return testRedisConfig(merged as BootstrapRedisConfig).then((r) => ({ ...r }));
      }
      return testS3Config({ ...(merged as BootstrapS3Config), enabled: true }).then(
        (r) => ({ ...r }),
      );
    },
    audit: () => {
      if (!audit) return;
      logAuditEvent({
        ...audit,
        summary: 'Updated infrastructure bootstrap configuration',
        outcome: 'success',
      });
    },
    onError: (error, { step }) => {
      logger.error(`Infrastructure settings ${step} failed`, errorFields(error));
      if (step === 'update' && audit) {
        logAuditEvent({
          ...audit,
          summary: 'Failed to update infrastructure bootstrap configuration',
          outcome: 'failure',
        });
      }
    },
  })(request);
}
