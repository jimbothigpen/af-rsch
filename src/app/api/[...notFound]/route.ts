import { createNotFoundRoute } from '@agent-fabric/core/contract';

const notFound = createNotFoundRoute();

export function GET(req: Request) {
  return notFound(req);
}

export function POST(req: Request) {
  return notFound(req);
}
