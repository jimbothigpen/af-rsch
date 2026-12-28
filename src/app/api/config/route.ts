import configManager from '@/lib/config';
import ModelRegistry from '@/lib/models/registry';
import { NextRequest, NextResponse } from 'next/server';
import { ConfigModelProvider } from '@/lib/config/types';
import { requireAdmin, requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

type SaveConfigBody = {
  key: string;
  value: unknown;
};

export const GET = async (req: NextRequest) => {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const isAdmin = auth.openDev || auth.user?.role === 'admin';
    const values = configManager.getRedactedConfig();
    const fields = configManager.getUIConfigSections();

    const modelRegistry = new ModelRegistry();
    const modelProviders = await modelRegistry.getActiveProviders();

    values.modelProviders = values.modelProviders.map(
      (mp: ConfigModelProvider) => {
        const activeProvider = modelProviders.find((p) => p.id === mp.id);

        return {
          ...mp,
          ...(isAdmin ? {} : { config: {} }),
          chatModels: activeProvider?.chatModels ?? mp.chatModels,
          embeddingModels:
            activeProvider?.embeddingModels ?? mp.embeddingModels,
        };
      },
    );

    if (!isAdmin) {
      values.search = {};
    }

    return NextResponse.json({
      values,
      fields,
      role: auth.user?.role ?? (auth.openDev ? 'admin' : 'user'),
      oidcEnabled: auth.oidcEnabled,
    });
  } catch (err) {
    console.error('Error in getting config: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<SaveConfigBody>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;

    if (!body.key || body.value === undefined) {
      return Response.json(
        {
          message: 'Key and value are required.',
        },
        {
          status: 400,
        },
      );
    }

    await configManager.updateConfig(body.key, body.value);

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/config',
      action: 'update',
      summary: `Updated config key "${body.key}"`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return Response.json(
      {
        message: 'Config updated successfully.',
      },
      {
        status: 200,
      },
    );
  } catch (err) {
    console.error('Error in getting config: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};
