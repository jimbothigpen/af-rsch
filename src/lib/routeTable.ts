import fs from 'node:fs';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  apiError,
  coreErrorSchema,
  createRouteTable,
  defineRoute,
  isPublicError,
  json,
  publicError,
  type OpenApiRoute,
} from '@agent-fabric/core/ops';
import generateSuggestions from '@/lib/agents/suggestions';
import { logAuditEvent } from '@/lib/audit/logger';
import { listApiKeys, requireApiKeyOrSession, requireSessionOrAdminKey, revokeOrDeleteApiKey } from '@/lib/auth/apiKeys';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { getEnvOrFile } from '@/lib/config/env';
import { redactConfigObject, mergeRedactedConfig } from '@/lib/config/secrets';
import { errorFields, logger } from '@/lib/logger';
import { resolveRoleLLM } from '@/lib/models/roles';
import ModelRegistry from '@/lib/models/registry';
import type { ModelWithProvider } from '@/lib/models/types';
import Scraper, { Crawl4AIScraper, getScrapingConfig, testCrawl4AIHealth } from '@/lib/scraper';
import { getRedactedScrapingConfig, saveScrapingConfig } from '@/lib/scraper/config';
import type { ScrapingConfig } from '@/lib/scraper/types';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { validateScrapeUrl } from '@/lib/utils/urlSecurity';

type Security = NonNullable<OpenApiRoute['security']>;

const SESSION: Security = [{ cookieAuth: [] }];
const idParamSchema = z.object({ id: z.string().min(1) });
const okObjectSchema = z.record(z.string(), z.unknown());

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request.',
  401: 'Unauthorized.',
  403: 'Forbidden.',
  404: 'Not found.',
  500: 'Internal error.',
  502: 'Upstream request failed.',
};

function responsesSpec(
  status: number,
  returns: string,
  security?: Security,
  extraErrors: number[] = [],
): OpenApiRoute['responses'] {
  const errors = [...(security ? [401, 403] : []), ...extraErrors];
  return {
    [status]:
      status === 204 || status === 302
        ? { description: returns }
        : { description: returns, schema: okObjectSchema },
    ...Object.fromEntries(
      errors.map((code) => [
        code,
        { description: ERROR_DESCRIPTIONS[code], schema: coreErrorSchema },
      ]),
    ),
  };
}

const DEFAULT_APK_URL =
  'https://github.com/jimbothigpen/af-rsch/releases/latest/download/af-rsch-android.apk';

function resolveApkSource():
  | { kind: 'file'; path: string }
  | { kind: 'redirect'; url: string }
  | { kind: 'disabled' } {
  const localPath = (getEnvOrFile('AF_RSCH_ANDROID_APK_PATH', '') ?? '').trim();
  if (localPath && fs.existsSync(localPath)) {
    return { kind: 'file', path: localPath };
  }
  const configuredUrl = (
    getEnvOrFile('AF_RSCH_ANDROID_APK_URL', DEFAULT_APK_URL) ?? DEFAULT_APK_URL
  ).trim();
  if (
    !configuredUrl ||
    configuredUrl.toLowerCase() === 'none' ||
    configuredUrl.toLowerCase() === 'false'
  ) {
    return { kind: 'disabled' };
  }
  return { kind: 'redirect', url: configuredUrl };
}

const notConfigured = () =>
  apiError(
    404,
    'not_configured',
    'Android APK download is not configured on this instance.',
  );

function apkReadFailed(err: unknown) {
  logger.error('Failed to read the Android APK', errorFields(err));
  return apiError(500, 'internal_error', 'Failed to read the Android app');
}

interface SuggestionsGenerationBody {
  chatHistory: [string, string][];
  chatModel: ModelWithProvider;
}

/**
 * Declarative route table backed by `@agent-fabric/core/ops`.
 * Auth and CSRF run inside each handler before reading the request body so
 * status codes, authorization order, and response shapes stay unchanged.
 */
export const apiRouteTable = createRouteTable([
  defineRoute({
    method: 'head',
    path: '/api/downloads/android',
    summary: 'Check for the Android app',
    tags: ['ops'],
    security: SESSION,
    responses: responsesSpec(200, 'APK headers.', SESSION, [404, 500]),
    async handler({ request }) {
      const auth = await requireAuth(request);
      if (!auth.ok) return auth.response;

      const src = resolveApkSource();
      if (src.kind === 'disabled') return notConfigured();
      if (src.kind === 'file') {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(src.path);
          // stat succeeds on directories and on files we may not read.
          if (!stat.isFile()) throw new Error('APK path is not a file');
          fs.accessSync(src.path, fs.constants.R_OK);
        } catch (err) {
          return apkReadFailed(err);
        }
        return new NextResponse(null, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Length': String(stat.size),
            'Content-Disposition': 'attachment; filename="af-rsch-android.apk"',
          },
        });
      }
      return NextResponse.redirect(src.url, 302);
    },
  }),
  defineRoute({
    method: 'get',
    path: '/api/downloads/android',
    summary: 'Download the Android app',
    tags: ['ops'],
    security: SESSION,
    responses: responsesSpec(200, 'APK file.', SESSION, [404, 500]),
    async handler({ request }) {
      const auth = await requireAuth(request);
      if (!auth.ok) return auth.response;

      const src = resolveApkSource();
      if (src.kind === 'disabled') return notConfigured();
      if (src.kind === 'file') {
        let buf: Buffer<ArrayBuffer>;
        try {
          buf = fs.readFileSync(src.path);
        } catch (err) {
          return apkReadFailed(err);
        }
        return new NextResponse(buf, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Length': String(buf.length),
            'Content-Disposition': 'attachment; filename="af-rsch-android.apk"',
            'Cache-Control': 'public, max-age=300',
          },
        });
      }
      return NextResponse.redirect(src.url, 302);
    },
  }),
  defineRoute({
    method: 'post',
    path: '/api/suggestions',
    summary: 'Suggest follow-up questions',
    tags: ['search'],
    security: SESSION,
    responses: responsesSpec(200, 'Suggestions.', SESSION, [500]),
    async handler({ request }) {
      const csrf = enforceCsrf(request);
      if (csrf) return csrf;

      const auth = await requireAuth(request);
      if (!auth.ok) return auth.response;

      const parsed = await parseJsonBody<SuggestionsGenerationBody>(request);
      if (!parsed.ok) return parsed.response;

      try {
        const body = parsed.data;
        const registry = new ModelRegistry();
        const baseLlm = await registry.loadChatModel(
          body.chatModel.providerId,
          body.chatModel.key,
        );
        const llm = resolveRoleLLM('utility', baseLlm, registry);
        const suggestions = await generateSuggestions(
          {
            chatHistory: body.chatHistory.map(([role, content]) => ({
              role: role === 'human' ? 'user' : 'assistant',
              content,
            })),
          },
          llm,
        );
        return Response.json({ suggestions }, { status: 200 });
      } catch (err) {
        logger.error('An error occurred while generating suggestions', errorFields(err));
        return apiError(
          500,
          'internal_error',
          'An error occurred while generating suggestions',
        );
      }
    },
  }),
  defineRoute({
    method: 'get',
    path: '/api/keys',
    summary: 'List local API keys (50 by default, at most 200; revoked and expired left out)',
    tags: ['auth'],
    security: SESSION,
    responses: responsesSpec(
      200,
      'API keys page: items and nextCursor. Query: limit, cursor, q (name and prefix), include=inactive, all=true (admins).',
      SESSION,
      [400],
    ),
    async handler({ request }) {
      const auth = await requireSessionOrAdminKey(request, requireAuth);
      if (!auth.ok) return auth.response;
      try {
        return await listApiKeys(request, auth.actor);
      } catch (err) {
        if (isPublicError(err)) return publicError(err);
        return apiError(500, 'internal_error', 'Failed to list API keys');
      }
    },
  }),
  defineRoute({
    method: 'delete',
    path: '/api/keys/{id}',
    summary: 'Revoke local API key',
    tags: ['auth'],
    security: SESSION,
    params: idParamSchema,
    responses: responsesSpec(200, 'API key revoked.', SESSION, [400, 404]),
    async handler({ request, params }) {
      const csrf = enforceCsrf(request);
      if (csrf) return csrf;

      const auth = await requireSessionOrAdminKey(request, requireAuth);
      if (!auth.ok) return auth.response;

      const { id } = params;
      const hardDelete = new URL(request.url).searchParams.get('hard') === 'true';
      try {
        await revokeOrDeleteApiKey(id, auth.actor, hardDelete);
        logAuditEvent({
          actor: auth.user,
          authMethod: auth.authMethod,
          resource: '/api/keys/[id]',
          action: hardDelete ? 'api_key.delete' : 'api_key.revoke',
          summary: `${hardDelete ? 'Deleted' : 'Revoked'} API key "${id}"`,
          outcome: 'success',
          tenantId: auth.user?.tenantId,
        });
        return NextResponse.json({ ok: true });
      } catch (err) {
        const msg = (err as Error)?.message || 'Failed to revoke API key';
        logAuditEvent({
          actor: auth.user,
          authMethod: auth.authMethod,
          resource: '/api/keys/[id]',
          action: 'api_key.revoke',
          summary: `Failed to revoke API key "${id}"`,
          outcome: 'failure',
          tenantId: auth.user?.tenantId,
        });
        if (msg.startsWith('Forbidden')) return apiError(403, 'forbidden', 'Forbidden');
        if (msg.includes('not found')) return apiError(404, 'not_found', 'API key not found');
        return apiError(500, 'internal_error', 'Failed to revoke API key');
      }
    },
  }),
  defineRoute({
    method: 'get',
    path: '/api/scraping-settings',
    summary: 'Get scraping settings',
    tags: ['admin'],
    security: SESSION,
    responses: responsesSpec(200, 'Scraping settings.', SESSION),
    async handler({ request }) {
      const auth = await requireApiKeyOrSession(request, ['rsch:config:write']);
      if (!auth.ok) return auth.response;
      if (!auth.apiKey && auth.actor.role !== 'admin') {
        return apiError(403, 'admin_required', 'Admin privileges required');
      }
      return NextResponse.json({ scraping: getRedactedScrapingConfig() });
    },
  }),
  defineRoute({
    method: 'post',
    path: '/api/scraping-settings',
    summary: 'Save scraping settings',
    tags: ['admin'],
    security: SESSION,
    responses: responsesSpec(200, 'Saved.', SESSION, [400]),
    async handler({ request }) {
      const csrf = enforceCsrf(request);
      if (csrf) return csrf;

      const auth = await requireApiKeyOrSession(request, ['rsch:config:write']);
      if (!auth.ok) return auth.response;
      if (!auth.apiKey && auth.actor.role !== 'admin') {
        return apiError(403, 'admin_required', 'Admin privileges required');
      }

      const parsed = await parseJsonBody<Parameters<typeof saveScrapingConfig>[0]>(request);
      if (!parsed.ok) return parsed.response;

      try {
        const saved = await saveScrapingConfig(parsed.data || {});
        logAuditEvent({
          actor: auth.actor.userId ?? auth.actor.subject,
          authMethod: auth.apiKey
            ? 'api_key'
            : auth.actor.oidcEnabled
              ? 'oidc_session'
              : 'local',
          resource: '/api/scraping-settings',
          action: 'scraping_config.update',
          summary: 'Updated scraping configuration',
          outcome: 'success',
          tenantId: auth.actor.tenantId,
        });
        return NextResponse.json({
          ok: true,
          scraping: redactConfigObject(saved),
        });
      } catch {
        logAuditEvent({
          actor: auth.actor.userId ?? auth.actor.subject,
          authMethod: auth.apiKey
            ? 'api_key'
            : auth.actor.oidcEnabled
              ? 'oidc_session'
              : 'local',
          resource: '/api/scraping-settings',
          action: 'scraping_config.update',
          summary: 'Failed to update scraping configuration',
          outcome: 'failure',
          tenantId: auth.actor.tenantId,
        });
        return apiError(400, 'invalid_request', 'Failed to save scraping config');
      }
    },
  }),
  defineRoute({
    method: 'post',
    path: '/api/scraping-settings/test',
    summary: 'Test a scraper',
    tags: ['admin'],
    security: SESSION,
    responses: responsesSpec(200, 'Test result.', SESSION, [400, 500, 502]),
    async handler({ request }) {
      const csrf = enforceCsrf(request);
      if (csrf) return csrf;

      const auth = await requireApiKeyOrSession(request, ['rsch:config:write']);
      if (!auth.ok) return auth.response;
      if (!auth.apiKey && auth.actor.role !== 'admin') {
        return apiError(403, 'admin_required', 'Admin privileges required');
      }

      const parsed = await parseJsonBody<{
        testUrl?: unknown;
        config?: Partial<ScrapingConfig>;
      }>(request);
      if (!parsed.ok) return parsed.response;

      try {
        const body = parsed.data;
        const testUrl = typeof body?.testUrl === 'string' ? body.testUrl.trim() : '';
        const existing = getScrapingConfig();
        const effective = mergeRedactedConfig(existing, body?.config || {});

        if (!testUrl) {
          const health = await testCrawl4AIHealth(effective);
          return json(health, health.ok ? 200 : 502);
        }

        const urlCheck = await validateScrapeUrl(testUrl);
        if (!urlCheck.allowed) {
          return apiError(
            400,
            'blocked_address',
            urlCheck.reason || 'URL blocked by SSRF policy',
          );
        }

        const started = Date.now();
        if (effective.backend === 'crawl4ai' && effective.crawl4aiUrl) {
          try {
            const provider = new Crawl4AIScraper(effective);
            const result = await provider.scrape(urlCheck.normalizedUrl || testUrl, {
              markdownMode: effective.markdownMode,
              timeoutMs: effective.timeoutMs,
              bypassCache: true,
            });
            return NextResponse.json({
              ok: true,
              backend: result.backend,
              title: result.title,
              chars: result.markdown.length,
              latencyMs: Date.now() - started,
              preview: result.markdown.slice(0, 400),
            });
          } catch (err) {
            logger.error('Crawl4AI test scrape failed', errorFields(err));
            return json(
              {
                ok: false,
                backend: 'crawl4ai',
                latencyMs: Date.now() - started,
                error: 'Crawl4AI scrape failed',
              },
              502,
            );
          }
        }

        const result = await Scraper.scrapeRich(urlCheck.normalizedUrl || testUrl, {
          backendOverride: effective.backend,
          markdownMode: effective.markdownMode,
          timeoutMs: effective.timeoutMs,
          bypassCache: true,
        });

        const ok = result.backend !== 'error' && result.backend !== 'blocked';
        return json(
          {
            ok,
            backend: result.backend,
            title: result.title,
            chars: result.markdown.length,
            latencyMs: Date.now() - started,
            // Provider errors are logged by the scraper; never echo them.
            fallbackReason: result.metadata.fallbackReason
              ? 'An earlier scraper failed; see the server log'
              : undefined,
            preview: ok ? result.markdown.slice(0, 400) : '',
            error: ok ? undefined : 'Scrape failed',
          },
          ok ? 200 : 502,
        );
      } catch {
        return apiError(500, 'internal_error', 'Scrape test failed');
      }
    },
  }),
]);

/** Dispatches a Next.js route request through `apiRouteTable`. */
export function dispatchRoute(
  canonicalPath: string,
  request?: Request,
  method = 'GET',
): Promise<Response> {
  if (!request) {
    return apiRouteTable.handle(new Request(`http://localhost${canonicalPath}`, { method }));
  }
  const url = new URL(request.url);
  if (!canonicalPath.includes('{') && url.pathname !== canonicalPath) {
    url.pathname = canonicalPath;
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
    };
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
      init.body = request.body;
      init.duplex = 'half';
    }
    return apiRouteTable.handle(new Request(url, init));
  }
  return apiRouteTable.handle(request);
}
