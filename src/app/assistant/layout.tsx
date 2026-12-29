import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { pageMetadata } from '@agent-fabric/core/icons';

export const metadata: Metadata = pageMetadata('Assistant');

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
