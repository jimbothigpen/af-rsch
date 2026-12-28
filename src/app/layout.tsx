export const dynamic = 'force-dynamic';

import type { Metadata, Viewport } from 'next';
import { Montserrat } from 'next/font/google';
import { ServiceShell, type ServiceShellNavItem } from '@agent-fabric/core/next';
import { ServiceDocument } from '@agent-fabric/core/next/document';
import { serviceMetadata, serviceViewport } from '@agent-fabric/core/icons';
import { version } from '../../package.json';
import './globals.css';
import { Toaster } from 'sonner';
import PwaRegistrar from '@/components/PwaRegistrar';
import configManager from '@/lib/config';
import SetupWizard from '@/components/Setup/SetupWizard';
import { ChatProvider } from '@/lib/hooks/useChat';
import { getAuthContext } from '@/lib/auth/session';
import LoginScreen from '@/components/Auth/LoginScreen';

const montserrat = Montserrat({ weight: ['300', '400', '500', '600', '700'], subsets: ['latin'], display: 'swap', variable: '--font-montserrat', fallback: ['Arial', 'sans-serif'] });
const NAV: readonly ServiceShellNavItem[] = [
{ id: 'home', label: 'Home', href: '/', icon: 'home' },
{ id: 'search', label: 'Search', href: '/search', icon: 'search' },
{ id: 'library', label: 'Library', href: '/library', icon: 'library' },
{ id: 'research', label: 'Research', href: '/research', icon: 'research' },
];

export const metadata: Metadata = serviceMetadata('af-rsch', { title: 'af-rsch - Agent Fabric Research', description: 'af-rsch is an AI-powered research and answering engine.' });
export const viewport: Viewport = serviceViewport();

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
await configManager.hydrateFromDatabase();
const auth = await getAuthContext();
const needsLogin = !auth.openDev && !auth.authenticated;
return <ServiceDocument fontClassName={montserrat.variable} preferencesPath={false}>
<PwaRegistrar />
{needsLogin ? <LoginScreen /> : configManager.isSetupComplete() ? <ChatProvider>
<ServiceShell service={{ slug: 'af-rsch', name: 'af-rsch', version }} nav={NAV} session={auth}>
{children}
</ServiceShell>
<Toaster />
</ChatProvider> : <SetupWizard configSections={configManager.getUIConfigSections()} />}
</ServiceDocument>;
}
