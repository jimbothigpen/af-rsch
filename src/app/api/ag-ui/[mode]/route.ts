import { apiError } from '@agent-fabric/core/ops';
import {
  handleAgUiCapabilitiesGet,
  handleAgUiRunPost,
  VALID_AGUI_PRESETS,
  type AgUiPresetMode,
} from '@/lib/agui';

export const dynamic = 'force-dynamic';

function resolvePreset(raw: string): AgUiPresetMode | null {
  const norm = raw.toLowerCase();
  if (norm === 'speed') return 'fast';
  if (norm === 'web_search') return 'web-search';
  return VALID_AGUI_PRESETS.includes(norm as AgUiPresetMode)
    ? (norm as AgUiPresetMode)
    : null;
}

export async function GET(
  req: Request,
  context: { params: Promise<{ mode: string }> },
) {
  const { mode } = await context.params;
  const preset = resolvePreset(mode);
  if (!preset) {
    return apiError(
      404,
      'not_found',
      `Unknown AG-UI preset mode "${mode}". Valid modes: ${VALID_AGUI_PRESETS.join(', ')}`,
    );
  }
  return handleAgUiCapabilitiesGet(req, preset);
}

export async function POST(
  req: Request,
  context: { params: Promise<{ mode: string }> },
) {
  const { mode } = await context.params;
  const preset = resolvePreset(mode);
  if (!preset) {
    return apiError(
      404,
      'not_found',
      `Unknown AG-UI preset mode "${mode}". Valid modes: ${VALID_AGUI_PRESETS.join(', ')}`,
    );
  }
  return handleAgUiRunPost(req, preset);
}
