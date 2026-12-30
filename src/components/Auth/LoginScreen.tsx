'use client';

import { LoginPage } from '@agent-fabric/core/ui';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';

interface LoginScreenProps {
  oidcEnabled: boolean;
  localEnabled: boolean;
}

const LoginCard = (props: LoginScreenProps) => (
  <LoginPage
    {...props}
    service="af-rsch"
    errorCode={useSearchParams()?.get('authError')}
  />
);

const LoginScreen = (props: LoginScreenProps) => (
  <Suspense
    fallback={
      <div className="min-h-screen w-full bg-light-primary dark:bg-dark-primary" />
    }
  >
    <LoginCard {...props} />
  </Suspense>
);

export default LoginScreen;
