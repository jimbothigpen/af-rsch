import { NextRequest, NextResponse } from 'next/server';
import {
SESSION_COOKIE_NAME,
destroyAuthSession,
enforceCsrf,
} from '@/lib/auth/session';
import { resolvePublicBaseUrl } from '@/lib/auth/config';

export const dynamic = 'force-dynamic';

function methodNotAllowed() {
return NextResponse.json(
{ error: 'method_not_allowed' },
{ status: 405, headers: { Allow: 'POST' } },
);
}

export async function POST(req: NextRequest) {
const csrf = enforceCsrf(req);
if (csrf) return csrf;

const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
if (token) {
await destroyAuthSession(token);
}

const publicBase = resolvePublicBaseUrl(req);
const res = NextResponse.json({ ok: true }, { status: 200 });

res.cookies.set(SESSION_COOKIE_NAME, '', {
httpOnly: true,
sameSite: 'lax',
secure: publicBase.startsWith('https://'),
path: '/',
maxAge: 0,
});

return res;
}

export const GET = async () => methodNotAllowed();
export const DELETE = async () => methodNotAllowed();