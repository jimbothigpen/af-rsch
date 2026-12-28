'use client';

import type { ReactNode } from 'react';
import {
  ServiceShell,
  type ServiceShellNavItem,
  type ServiceShellService,
  type ServiceShellSession,
} from '@agent-fabric/core/next';

interface RschShellProps {
  service: ServiceShellService;
  nav: readonly ServiceShellNavItem[];
  session: ServiceShellSession;
  children: ReactNode;
}

const ASSISTANT: ServiceShellNavItem = {
  id: 'assistant',
  label: 'Assistant',
  href: '/assistant',
  icon: 'assistant',
};

export default function RschShell({
  service,
  nav,
  session,
  children,
}: RschShellProps) {
  const fullNav = nav.some((item) => item.href === ASSISTANT.href)
    ? nav
    : [...nav, ASSISTANT];
  return (
    <ServiceShell service={service} nav={fullNav} session={session}>
      {children}
    </ServiceShell>
  );
}
