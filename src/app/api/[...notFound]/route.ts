import { createNotFoundRoute } from '@agent-fabric/core/contract';

const notFound = createNotFoundRoute();

// Next's route type check wants a required request parameter.
const handle = (request: Request) => notFound(request);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
