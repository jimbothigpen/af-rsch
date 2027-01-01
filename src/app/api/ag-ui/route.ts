import { createAgUiHandler } from '@agent-fabric/core/protocol';
import { agUiOptions } from '@/lib/protocol/agui';

export const dynamic = 'force-dynamic';

export const GET = createAgUiHandler(agUiOptions);
export const POST = GET;
