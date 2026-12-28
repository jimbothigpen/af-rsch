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

export default function RschShell({
  service,
  nav,
  session,
  children,
}: RschShellProps) {
  return (
    <ServiceShell service={service} nav={nav} session={session}>
      {children}
    </ServiceShell>
  );
}
