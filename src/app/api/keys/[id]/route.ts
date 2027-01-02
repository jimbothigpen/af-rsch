import { dispatchRoute } from '@/lib/routeTable';

export function DELETE(
  req: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  void context;
  return dispatchRoute('/api/keys/{id}', req, 'DELETE');
}
