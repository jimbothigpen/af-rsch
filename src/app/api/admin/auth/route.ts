import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
import { getOidcConfig, OidcRuntimeConfig } from '@/lib/auth/config';
import { mergeRedactedConfig, redactConfigObject } from '@/lib/config/secrets';
import configManager from '@/lib/config';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const auth = await requireAdmin(req);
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
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const body = (await req.json()) as Partial<OidcRuntimeConfig>;
    const current = getOidcConfig();
    const merged = mergeRedactedConfig(current, {
      ...current,
      ...body,
    }) as OidcRuntimeConfig;

    configManager.updateConfig('auth.oidc', merged);

    return NextResponse.json(
      {
        oidc: redactConfigObject(getOidcConfig()),
        message: 'OIDC configuration updated.',
      },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error saving OIDC config:', err);
    return NextResponse.json(
      { error: 'failed_to_save_oidc_config' },
      { status: 500 },
    );
  }
};
