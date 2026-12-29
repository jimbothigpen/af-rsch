import { createNotFoundRoute } from '@agent-fabric/core/contract';

const notFound = createNotFoundRoute();
const handle = (req: Request) => notFound(req);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const HEAD = handle;
