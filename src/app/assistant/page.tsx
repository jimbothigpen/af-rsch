'use client';

import { AssistantPage } from '@agent-fabric/core/ui';
import PageGate from '@/components/Auth/PageGate';

export default function Page() {
  return (
    <PageGate>
      <AssistantPage />
    </PageGate>
  );
}
