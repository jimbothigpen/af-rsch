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

const LoginCard = () => {
  const searchParams = useSearchParams();
  const authError = searchParams?.get('authError');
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
  }) => {
    setBusy(true);
    setLoginError(undefined);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(credentials),
      });
      if (res.ok) {
        window.location.href = '/';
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
      onOidcLogin={() => {
        window.location.href = '/api/auth/oidc/login';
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
