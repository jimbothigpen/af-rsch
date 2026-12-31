import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import PageGate from '@/components/Auth/PageGate';
import ResearchClient from './ResearchClient';

export const metadata: Metadata = pageMetadata('Research');

export default function ResearchLibraryPage() {
  return (
    <PageGate>
      <ResearchClient />
    </PageGate>
  );
}
