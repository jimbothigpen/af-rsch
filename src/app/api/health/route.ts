import packageJson from '../../../../package.json';
import { createHealthHandler } from '@agent-fabric/core/ops';

export const dynamic = 'force-dynamic';

export const GET = createHealthHandler({
service: 'af-rsch',
version: packageJson.version,
});
