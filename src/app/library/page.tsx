import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import PageGate from '@/components/Auth/PageGate';
import LibraryClient from './LibraryClient';

export const metadata: Metadata = pageMetadata('Library');

export default function GatedPage() {
  return (
    <PageGate>
      <LibraryClient />
    </PageGate>
  );
}
