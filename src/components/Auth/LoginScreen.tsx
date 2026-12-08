'use client';

import { LoginScreen as CoreLoginScreen } from '@agent-fabric/core/ui';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';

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
  const error = authError
    ? AUTH_ERROR_MESSAGES[authError] || `Authentication error: ${authError}`
    : undefined;

  return (
    <CoreLoginScreen
      service="af-rsch"
      oidcEnabled={true}
      oidcLabel="Sign in with SSO (OIDC)"
      onOidcLogin={() => {
        window.location.href = '/api/auth/login';
      }}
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