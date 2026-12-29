import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import RschSettings from '@/components/Settings/RschSettings';
import PageGate from '@/components/Auth/PageGate';

export const metadata: Metadata = pageMetadata('Settings');

export default function Page() {
  return (
    <PageGate>
      <RschSettings />
    </PageGate>
  );
}
