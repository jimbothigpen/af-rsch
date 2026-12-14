import ModelRegistry from '@/lib/models/registry';
import { Model } from '@/lib/models/types';
import { NextRequest } from 'next/server';
import { enforceCsrf, requireAdmin } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const POST = async (
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const parsed = await parseJsonBody<Partial<Model> & { type: 'embedding' | 'chat' }>(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    if (!body.key || !body.name) {
      return Response.json(
        {
          message: 'Key and name must be provided',
        },
        {
          status: 400,
        },
      );
    }

    const registry = new ModelRegistry();

    await registry.addProviderModel(id, body.type, {
      ...body,
      key: body.key,
      name: body.name,
    });

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/providers/[id]/models',
      action: 'create',
      summary: `Added ${body.type} model "${body.key}" to provider "${id}"`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return Response.json(
      {
        message: 'Model added successfully',
      },
      {
        status: 200,
      },
    );
  } catch (err) {
    console.error('An error occurred while adding provider model', err);
    return Response.json(
      {
        message: 'An error has occurred.',
      },
      {
        status: 500,
      },
    );
  }
};

export const DELETE = async (
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const parsed = await parseJsonBody<{ key: string; type: 'embedding' | 'chat' }>(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;

    if (!body.key) {
      return Response.json(
        {
          message: 'Key and name must be provided',
        },
        {
          status: 400,
        },
      );
    }

    const registry = new ModelRegistry();

    await registry.removeProviderModel(id, body.type, body.key);

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/providers/[id]/models',
      action: 'delete',
      summary: `Removed ${body.type} model "${body.key}" from provider "${id}"`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return Response.json(
      {
        message: 'Model added successfully',
      },
      {
        status: 200,
      },
    );
  } catch (err) {
    console.error('An error occurred while deleting provider model', err);
    return Response.json(
      {
        message: 'An error has occurred.',
      },
      {
        status: 500,
      },
    );
  }
};
