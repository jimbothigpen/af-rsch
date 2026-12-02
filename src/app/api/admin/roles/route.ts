import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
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
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json()) as {
      roles?: Partial<Record<ModelRoleName, Partial<RoleSlotConfig>>>;
    };
    const updated = saveModelRolesConfig(body.roles || {});
    return NextResponse.json(
      {
        roles: updated,
        message: 'Model roles updated.',
      },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error saving model roles:', err);
    return NextResponse.json(
      { error: 'failed_to_save_model_roles' },
      { status: 500 },
    );
  }
};
