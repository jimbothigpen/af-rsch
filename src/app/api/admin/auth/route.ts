import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { requireSessionOrAdminKey } from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { getOidcConfig, OidcRuntimeConfig } from '@/lib/auth/config';
import { mergeRedactedConfig, redactConfigObject } from '@/lib/config/secrets';
import configManager from '@/lib/config';
import { logAuditEvent } from '@/lib/audit/logger';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const auth = await requireSessionOrAdminKey(req, requireAdmin);
  if (!auth.ok) return auth.response;

  const cfg = getOidcConfig();
  return NextResponse.json(
    {
      oidc: redactConfigObject(cfg),
    },
    { status: 200 },
  );
};

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireSessionOrAdminKey(req, requireAdmin);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<Partial<OidcRuntimeConfig>>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const current = getOidcConfig();
    const merged = mergeRedactedConfig(current, {
      ...current,
      ...body,
    }) as OidcRuntimeConfig;

    await configManager.updateConfig('auth.oidc', merged);

    logAuditEvent({
      actor: auth.user,
      authMethod: auth.authMethod,
      resource: '/api/admin/auth',
      action: 'auth_config.update',
      summary: 'Updated OIDC authentication configuration',
      outcome: 'success',
    });

    return NextResponse.json(
      {
        oidc: redactConfigObject(getOidcConfig()),
        message: 'OIDC configuration updated.',
      },
      { status: 200 },
    );
  } catch (err) {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.authMethod,
      resource: '/api/admin/auth',
      action: 'auth_config.update',
      summary: 'Failed to update OIDC authentication configuration',
      outcome: 'failure',
    });
    logger.error('Error saving OIDC config', errorFields(err));
    return apiError(
      500,
      'failed_to_save_oidc_config',
      'Failed to save OIDC configuration',
    );
  }
};
