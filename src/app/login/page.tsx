import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import LoginScreen from '@/components/Auth/LoginScreen';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = pageMetadata('Sign In');

/** Public sign-in route targeted by `<AuthGate>` when a session expires. */
export default function LoginPage() {
  return <LoginScreen />;
}
