import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { dbRepo } from '@/lib/db/repository';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (!auth.user) {
    return NextResponse.json(
      { preferences: {}, personalization: {} },
      { status: 200 },
    );
  }
  return NextResponse.json(
    {
      preferences: auth.user.preferences,
      personalization: auth.user.personalization,
    },
    { status: 200 },
  );
};

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;
  if (!auth.user) {
    return NextResponse.json({ ok: true }, { status: 200 });
  }

  const parsed = await parseJsonBody<Record<string, any>>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const updated = await dbRepo.updateUserSettings(auth.user.id, {
      ...(body.preferences && typeof body.preferences === 'object'
        ? { preferences: body.preferences }
        : {}),
      ...(body.personalization && typeof body.personalization === 'object'
        ? { personalization: body.personalization }
        : {}),
    });
    logAuditEvent({
      actor: auth.user.id,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/user/preferences',
      action: 'update',
      summary: 'Updated user preferences/personalization',
      outcome: 'success',
      tenantId: auth.user.tenantId,
    });
    return NextResponse.json(
      {
        preferences: updated?.preferences || {},
        personalization: updated?.personalization || {},
      },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error updating user preferences:', err);
    return apiError(
      500,
      'failed_to_save_preferences',
      'Failed to save user preferences',
    );
  }
};
