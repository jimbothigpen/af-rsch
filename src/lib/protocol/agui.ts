import type { AgUiHandlerOptions } from '@agent-fabric/core/protocol';
import { buildAgUiCapabilities, runAgUi, VALID_AGUI_PRESETS, type AgUiPresetMode } from '@/lib/agui';
import { resolvePublicOrigin } from '@/lib/a2a';
import { authenticateAgUiRequest, type ProtocolServiceActor } from './auth';

export const agUiOptions: AgUiHandlerOptions<ProtocolServiceActor> = {
  authenticate: authenticateAgUiRequest,
  modes: VALID_AGUI_PRESETS,
  aliases: { speed: 'fast', web_search: 'web-search' },
  capabilities: (request, { mode }) => buildAgUiCapabilities(resolvePublicOrigin(request), mode as AgUiPresetMode | undefined),
  run: runAgUi,
};
