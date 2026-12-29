'use client';

import { LoginScreen as CoreLoginScreen } from '@agent-fabric/core/ui';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  not_configured: 'OIDC authentication is enabled but not fully configured.',
  missing_params: 'Missing authorization parameters from identity provider.',
  invalid_state: 'Login session expired or invalid state. Please try again.',
  access_denied: 'Your account is not in an authorized access group.',
  callback_failed: 'Authentication failed during callback verification.',
};

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_DECODE_PASSES = 3;
const MAX_RETURN_PATH_LENGTH = 1024;

function splitPathPart(value: string): string {
  const q = value.indexOf('?');
  const h = value.indexOf('#');
  let end = value.length;
  if (q !== -1 && q < end) end = q;
  if (h !== -1 && h < end) end = h;
  return value.slice(0, end);
}

function hasUnsafePathChars(pathPart: string): boolean {
  return !pathPart.startsWith('/') || pathPart.includes('//') || pathPart.includes('\\');
}

/** Sanitizes a post-login redirect target so only same-origin relative paths are accepted. */
function safeReturnPath(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return '/';
  if (CONTROL_CHARS_RE.test(value)) return '/';
  const rawPath = splitPathPart(value);
  if (hasUnsafePathChars(rawPath)) return '/';

  let decoded = value;
  let decodedPath = rawPath;
  for (
    let i = 0;
    i < MAX_DECODE_PASSES && (decoded.includes('%') || decodedPath.includes('%'));
    i += 1
  ) {
    try {
      const next = decodeURIComponent(decoded);
      const nextPath = decodeURIComponent(decodedPath);
      if (next === decoded && nextPath === decodedPath) break;
      decoded = next;
      decodedPath = nextPath;
    } catch {
      return '/';
    }
    if (CONTROL_CHARS_RE.test(decoded) || hasUnsafePathChars(decodedPath)) return '/';
  }

  try {
    const parsed = new URL(value, 'https://placeholder.invalid');
    if (parsed.origin !== 'https://placeholder.invalid') return '/';
    const encoded = parsed.pathname + parsed.search + parsed.hash;
    if (encoded.length > MAX_RETURN_PATH_LENGTH) return '/';
    return encoded;
  } catch {
    return '/';
  }
}

const LoginCard = () => {
  const searchParams = useSearchParams();
  const authError = searchParams?.get('authError');
  const returnTo = safeReturnPath(searchParams?.get('return_to'));
  const [capabilities, setCapabilities] = useState<{
    oidcEnabled?: boolean;
    localEnabled?: boolean;
  }>({});
  const [busy, setBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/capabilities', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setCapabilities({
          oidcEnabled:
            typeof data.oidcEnabled === 'boolean' ? data.oidcEnabled : undefined,
          localEnabled:
            typeof data.localEnabled === 'boolean' ? data.localEnabled : undefined,
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const error = loginError
    ? loginError
    : authError
      ? AUTH_ERROR_MESSAGES[authError] || `Authentication error: ${authError}`
      : undefined;

  const onLocalLogin = async (credentials: {
    username: string;
    password: string;
    returnTo?: string;
  }) => {
    setBusy(true);
    setLoginError(undefined);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: credentials.username,
          password: credentials.password,
        }),
      });
      if (res.ok) {
        window.location.href = safeReturnPath(credentials.returnTo ?? returnTo);
        return;
      }
      const data = await res.json().catch(() => null);
      const code = data?.error;
      if (res.status === 429) {
        setLoginError('Too many attempts. Please wait and try again.');
      } else if (code === 'local_login_disabled' || code === 'local_auth_disabled') {
        setLoginError('Local sign-in is not enabled on this deployment.');
      } else {
        setLoginError('Invalid username or password.');
      }
    } catch {
      setLoginError('Sign-in failed. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <CoreLoginScreen
      service="af-rsch"
      oidcEnabled={capabilities.oidcEnabled}
      localEnabled={capabilities.localEnabled}
      returnTo={returnTo}
      onOidcLogin={(target) => {
        const next = safeReturnPath(target ?? returnTo);
        window.location.href =
          next === '/'
            ? '/api/auth/oidc/login'
            : `/api/auth/oidc/login?return_to=${encodeURIComponent(next)}`;
      }}
      onLocalLogin={onLocalLogin}
      busy={busy}
      error={error}
    />
  );
};

const LoginScreen = () => (
  <Suspense
    fallback={
      <div className="min-h-screen w-full bg-light-primary dark:bg-dark-primary" />
    }
  >
    <LoginCard />
  </Suspense>
);

export default LoginScreen;
