import { apiError } from '@agent-fabric/core/ops';
import ModelRegistry from '@/lib/models/registry';
import configManager from '@/lib/config';
import { NextRequest } from 'next/server';
import { enforceCsrf, requireAdmin } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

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

    if (!id) {
      return apiError(400, 'invalid_request', 'Provider ID is required.');
    }

    const registry = new ModelRegistry();
    await registry.removeProvider(id);

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/providers/[id]',
      action: 'delete',
      summary: `Deleted provider "${id}"`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return Response.json(
      {
        message: 'Provider deleted successfully.',
      },
      {
        status: 200,
      },
    );
  } catch (err: any) {
    console.error('An error occurred while deleting provider', err.message);
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};

export const PATCH = async (
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const { name, config } = body;
    const { id } = await params;

    if (!id || !name || !config) {
      return apiError(400, 'invalid_request', 'Missing required fields.');
    }

    const registry = new ModelRegistry();

    const updatedProvider = await registry.updateProvider(id, name, config);

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/providers/[id]',
      action: 'update',
      summary: `Updated provider "${id}" (${name})`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return Response.json(
      {
        provider: configManager.redactProviderConfig(updatedProvider),
      },
      {
        status: 200,
      },
    );
  } catch (err: any) {
    console.error('An error occurred while updating provider', err.message);
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};
