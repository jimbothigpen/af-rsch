import { NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  getRedactedScrapingConfig,
  saveScrapingConfig,
} from '@/lib/scraper/config';
import { redactConfigObject } from '@/lib/config/secrets';

export async function GET(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  return NextResponse.json({
    scraping: getRedactedScrapingConfig(),
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<Parameters<typeof saveScrapingConfig>[0]>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const saved = await saveScrapingConfig(body || {});
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/scraping',
      action: 'scraping_config.update',
      summary: 'Updated scraping configuration',
      outcome: 'success',
    });
    return NextResponse.json({
      ok: true,
      scraping: redactConfigObject(saved),
    });
  } catch {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/scraping',
      action: 'scraping_config.update',
      summary: 'Failed to update scraping configuration',
      outcome: 'failure',
    });
    return apiError(400, 'invalid_request', 'Failed to save scraping config');
  }
}
