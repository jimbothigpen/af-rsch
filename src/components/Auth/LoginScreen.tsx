'use client';

import { Lock, LogIn } from 'lucide-react';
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

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-light-primary dark:bg-dark-primary p-4">
      <div className="w-full max-w-md rounded-2xl border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 p-8 shadow-sm space-y-6">
        <div className="flex flex-col items-center text-center space-y-3">
          <div className="p-3 rounded-xl bg-sky-500/15 text-sky-500">
            <Lock className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-semibold text-black dark:text-white">
            Sign in to af-rsch
          </h1>
          <p className="text-xs text-black/60 dark:text-white/60">
            Authenticate with your identity provider to access your search
            history, uploads, and research library.
          </p>
        </div>

        {authError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300">
            {AUTH_ERROR_MESSAGES[authError] || `Authentication error: ${authError}`}
          </div>
        )}

        <a
          href="/api/auth/login"
          className="w-full flex items-center justify-center gap-2 rounded-xl bg-sky-500 px-4 py-3 text-sm font-medium text-white hover:opacity-90 active:scale-[0.99] transition"
        >
          <LogIn className="h-4 w-4" />
          Sign in with SSO (OIDC)
        </a>
      </div>
    </div>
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
