import { NextResponse } from 'next/server';
import { buildAgentCard, resolvePublicOrigin } from '@/lib/a2a';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const card = buildAgentCard(resolvePublicOrigin(req));
  return NextResponse.json(card, {
    headers: {
      'Cache-Control': 'public, max-age=60',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
