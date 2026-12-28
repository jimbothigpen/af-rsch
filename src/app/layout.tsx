export const dynamic = 'force-dynamic';

import type { Metadata, Viewport } from 'next';
import { Montserrat } from 'next/font/google';
import { ThemeProvider, type NavItem } from '@agent-fabric/core/ui';
import RschShell from '@/components/RschShell';
import { createManifest } from '@agent-fabric/core/icons';
import { resolveVersion } from '@agent-fabric/core/ops';
import './globals.css';
import { cn } from '@/lib/utils';
import { Toaster } from 'sonner';
import PwaRegistrar from '@/components/PwaRegistrar';
import configManager from '@/lib/config';
import SetupWizard from '@/components/Setup/SetupWizard';
import { ChatProvider } from '@/lib/hooks/useChat';
import { getAuthContext } from '@/lib/auth/session';
import LoginScreen from '@/components/Auth/LoginScreen';

const montserrat = Montserrat({
  weight: ['300', '400', '500', '600', '700'],
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-montserrat',
  fallback: ['Arial', 'sans-serif'],
});

const NAV: readonly NavItem[] = [
  { id: 'home', label: 'Home', href: '/' },
  { id: 'search', label: 'Search', href: '/search' },
  { id: 'library', label: 'Library', href: '/library' },
  { id: 'research', label: 'Research', href: '/research' },
];

const suiteManifest = createManifest('af-rsch', {
  name: 'af-rsch - Agent Fabric Research',
  shortName: 'af-rsch',
});

export const metadata: Metadata = {
  title: String(suiteManifest.name || 'af-rsch - Agent Fabric Research'),
  description: 'af-rsch is an AI-powered research and answering engine.',
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'af-rsch',
  },
  icons: {
    icon: [
      { url: '/favicon.svg', type: 'image/svg+xml' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fcfcf9' },
    { media: '(prefers-color-scheme: dark)', color: '#0a0a0a' },
  ],
};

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
    <html
      className={cn('h-full', montserrat.variable)}
      lang="en"
      suppressHydrationWarning
    >
      <body className={cn('h-full font-sans antialiased', montserrat.className)}>
        <script
          id="af-theme-migration"
          dangerouslySetInnerHTML={{
            __html: `(function(){try{if(!localStorage.getItem('af-theme')){var t=localStorage.getItem('theme');if(t==='light'||t==='dark'||t==='system'){localStorage.setItem('af-theme',t);localStorage.removeItem('theme');}}}catch(e){}})();`,
          }}
        />
        <PwaRegistrar />
        <ThemeProvider darkMode="class" defaultMode="dark">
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
                settingsHref="/settings"
                user={suiteUser}
              >
                <div className="max-w-screen-lg lg:mx-auto mx-4">{children}</div>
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
        </ThemeProvider>
      </body>
    </html>
  );
}
