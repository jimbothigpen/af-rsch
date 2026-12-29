'use client';

import { createContext, useContext, type ReactNode } from 'react';
import { AuthGate } from '@agent-fabric/core/ui';

/** `false` without a provider, so a page is gated unless the server says otherwise. */
const OpenDevContext = createContext(false);

export function OpenDevProvider({
  openDev,
  children,
}: {
  openDev: boolean;
  children: ReactNode;
}) {
  return <OpenDevContext.Provider value={openDev}>{children}</OpenDevContext.Provider>;
}

/**
 * Every page renders inside this gate. Open-dev has no user to sign in, and
 * core's `<AuthGate>` would send it to a sign-in that does not exist.
 */
export default function PageGate({ children }: { children: ReactNode }) {
  return useContext(OpenDevContext) ? <>{children}</> : <AuthGate>{children}</AuthGate>;
}
