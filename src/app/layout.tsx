export const dynamic = 'force-dynamic';

import type { Metadata, Viewport } from 'next';
import { Montserrat } from 'next/font/google';
import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
import type { ServiceShellNavItem } from '@agent-fabric/core/next';
import { ServiceDocument } from '@agent-fabric/core/next/document';
import { resolveVersion } from '@agent-fabric/core/ops';
import RschShell from '@/components/RschShell';
import './globals.css';
import { Toaster } from 'sonner';
import PwaRegistrar from '@/components/PwaRegistrar';
import configManager from '@/lib/config';
import SetupWizard from '@/components/Setup/SetupWizard';
import { ChatProvider } from '@/lib/hooks/useChat';
import { getAuthContext } from '@/lib/auth/session';
import LoginScreen from '@/components/Auth/LoginScreen';
import { OpenDevProvider } from '@/components/Auth/PageGate';

const montserrat = Montserrat({
  weight: ['300', '400', '500', '600', '700'],
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-montserrat',
  fallback: ['Arial', 'sans-serif'],
});

const NAV: readonly ServiceShellNavItem[] = [
  { id: 'home', label: 'Home', href: '/', icon: 'home' },
  { id: 'search', label: 'Search', href: '/search', icon: 'search' },
  { id: 'library', label: 'Library', href: '/library', icon: 'library' },
  { id: 'research', label: 'Research', href: '/research', icon: 'research' },
];

export const metadata: Metadata = serviceMetadata('af-rsch', {
  title: 'af-rsch - Agent Fabric Research',
  description: 'af-rsch is an AI-powered research and answering engine.',
});

export const viewport: Viewport = serviceViewport();

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  await configManager.hydrateFromDatabase();
  const auth = await getAuthContext();
  const setupComplete = configManager.isSetupComplete();
  const configSections = configManager.getUIConfigSections();

  const needsLogin = !auth.openDev && !auth.authenticated;
  const suiteUser =
    auth.authenticated && auth.user
      ? {
          id: auth.user.id,
          name: auth.user.name,
          email: auth.user.email,
          username: auth.user.username,
          role: auth.user.role,
        }
      : null;

  return (
    <ServiceDocument fontClassName={montserrat.variable}>
      <script
        id="af-theme-migration"
        dangerouslySetInnerHTML={{
          __html: `(function(){try{if(!localStorage.getItem('af-theme')){var t=localStorage.getItem('theme');if(t==='light'||t==='dark'||t==='system'){localStorage.setItem('af-theme',t);localStorage.removeItem('theme');}}}catch(e){}})();`,
        }}
      />
      <PwaRegistrar />
      {needsLogin ? (
        <LoginScreen />
      ) : setupComplete ? (
        <ChatProvider>
          <RschShell
            service={{
              slug: 'af-rsch',
              name: 'af-rsch',
              version: resolveVersion().version,
            }}
            nav={NAV}
            session={suiteUser}
          >
            <OpenDevProvider openDev={auth.openDev}>{children}</OpenDevProvider>
          </RschShell>
          <Toaster
            toastOptions={{
              unstyled: true,
              classNames: {
                toast:
                  'bg-af-light-secondary dark:bg-af-dark-secondary dark:text-af-light-primary/70 text-af-dark-primary/70 rounded-lg p-4 flex flex-row items-center space-x-2',
              },
            }}
          />
        </ChatProvider>
      ) : (
        <SetupWizard configSections={configSections} />
      )}
    </ServiceDocument>
  );
}
