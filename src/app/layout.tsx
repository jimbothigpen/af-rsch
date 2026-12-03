export const dynamic = 'force-dynamic';

import type { Metadata } from 'next';
import { Montserrat } from 'next/font/google';
import './globals.css';
import { cn } from '@/lib/utils';
import Sidebar from '@/components/Sidebar';
import { Toaster } from 'sonner';
import ThemeProvider from '@/components/theme/Provider';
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

export const metadata: Metadata = {
  title: 'af-rsch - Agent Fabric Research',
  description: 'af-rsch is an AI-powered research and answering engine.',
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

  const needsLogin = auth.oidcEnabled && !auth.authenticated;

  return (
    <html
      className={cn('h-full', montserrat.variable)}
      lang="en"
      suppressHydrationWarning
    >
      <body className={cn('h-full font-sans antialiased', montserrat.className)}>
        <ThemeProvider>
          {needsLogin ? (
            <LoginScreen />
          ) : setupComplete ? (
            <ChatProvider>
              <Sidebar>{children}</Sidebar>
              <Toaster
                toastOptions={{
                  unstyled: true,
                  classNames: {
                    toast:
                      'bg-light-secondary dark:bg-dark-secondary dark:text-white/70 text-black/70 rounded-lg p-4 flex flex-row items-center space-x-2',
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
