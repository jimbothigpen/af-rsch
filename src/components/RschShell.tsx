'use client';

import { usePathname } from 'next/navigation';
import { SuiteShell, userLabel, type SuiteShellProps } from '@agent-fabric/core/ui';

interface RschShellProps extends Omit<SuiteShellProps, 'currentPath' | 'user'> {
  user: {
    id: string;
    name: string | null;
    username: string;
    email: string | null;
    role: string;
  } | null;
}

const ASSISTANT = { id: 'assistant', label: 'Assistant', href: '/assistant' };

export default function RschShell({ user, nav, ...shell }: RschShellProps) {
  return (
    <SuiteShell
      {...shell}
      nav={[...(nav ?? []), ASSISTANT]}
      currentPath={usePathname()}
      user={user ? { label: userLabel(user) ?? user.id, role: user.role } : null}
    />
  );
}
