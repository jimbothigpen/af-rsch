import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import PageGate from '@/components/Auth/PageGate';
import SearchClient from './SearchClient';

export const metadata: Metadata = pageMetadata('Search');

export default function WebSearchPage() {
  return (
    <PageGate>
      <SearchClient />
    </PageGate>
  );
}
