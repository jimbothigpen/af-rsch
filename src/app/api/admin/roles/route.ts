import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  getModelRolesConfig,
  ModelRoleName,
  ROLE_DEFINITIONS,
  RoleSlotConfig,
  saveModelRolesConfig,
} from '@/lib/models/roles';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  return NextResponse.json(
    {
      definitions: ROLE_DEFINITIONS,
      roles: getModelRolesConfig(),
    },
    { status: 200 },
  );
};

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{
    roles?: Partial<Record<ModelRoleName, Partial<RoleSlotConfig>>>;
  }>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const updated = await saveModelRolesConfig(body.roles || {});
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/roles',
      action: 'update',
      summary: 'Updated model role configuration',
      outcome: 'success',
    });
    return NextResponse.json(
      {
        roles: updated,
        message: 'Model roles updated.',
      },
      { status: 200 },
    );
  } catch (err) {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/roles',
      action: 'update',
      summary: 'Failed to update model role configuration',
      outcome: 'failure',
    });
    console.error('Error saving model roles:', err);
    return apiError(
      500,
      'failed_to_save_model_roles',
      'Failed to save model role configuration',
    );
  }
};
