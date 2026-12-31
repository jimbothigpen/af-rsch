import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import { AssistantPage } from '@agent-fabric/core/ui';
import PageGate from '@/components/Auth/PageGate';

export const metadata: Metadata = pageMetadata('Assistant');

export default function Page() {
  return (
    <PageGate>
      <AssistantPage />
    </PageGate>
  );
}
