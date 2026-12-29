import LoginScreen from '@/components/Auth/LoginScreen';

export const dynamic = 'force-dynamic';

/** Public sign-in route targeted by `<AuthGate>` when a session expires. */
export default function LoginPage() {
  return <LoginScreen />;
}
