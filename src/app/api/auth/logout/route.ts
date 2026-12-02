import { NextRequest, NextResponse } from 'next/server';
import {
  SESSION_COOKIE_NAME,
  destroyAuthSession,
} from '@/lib/auth/session';
import { resolvePublicBaseUrl } from '@/lib/auth/config';

export const dynamic = 'force-dynamic';

async function handleLogout(req: NextRequest, redirect: boolean) {
  const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (token) {
    await destroyAuthSession(token);
  }

  const publicBase = resolvePublicBaseUrl(req);
  const res = redirect
    ? NextResponse.redirect(`${publicBase}/`)
    : NextResponse.json({ ok: true }, { status: 200 });

  res.cookies.set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: publicBase.startsWith('https://'),
    path: '/',
    maxAge: 0,
  });

  return res;
}

export const POST = async (req: NextRequest) => handleLogout(req, false);
export const GET = async (req: NextRequest) => handleLogout(req, true);
