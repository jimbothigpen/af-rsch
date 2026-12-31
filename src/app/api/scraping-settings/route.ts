import { NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { enforceCsrf } from '@/lib/auth/session';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  getRedactedScrapingConfig,
  saveScrapingConfig,
} from '@/lib/scraper/config';
import { redactConfigObject } from '@/lib/config/secrets';

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
  if (!auth.ok) return auth.response;
  if (!auth.apiKey && auth.actor.role !== 'admin') {
    return apiError(403, 'admin_required', 'Admin privileges required');
  }

  return NextResponse.json({
    scraping: getRedactedScrapingConfig(),
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
  if (!auth.ok) return auth.response;
  if (!auth.apiKey && auth.actor.role !== 'admin') {
    return apiError(403, 'admin_required', 'Admin privileges required');
  }

  const parsed = await parseJsonBody<Parameters<typeof saveScrapingConfig>[0]>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const saved = await saveScrapingConfig(body || {});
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
}
