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

export default function RschShell({ user, ...shell }: RschShellProps) {
  return (
    <SuiteShell
      {...shell}
      currentPath={usePathname()}
      user={user ? { label: userLabel(user) ?? user.id, role: user.role } : null}
    />
  );
}
