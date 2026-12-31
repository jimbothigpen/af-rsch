import type { Metadata } from 'next';
import { pageMetadata } from '@agent-fabric/core/icons';
import ChatWindow from '@/components/ChatWindow';
import PageGate from '@/components/Auth/PageGate';

export const metadata: Metadata = pageMetadata('Chat');

export default function Page() {
  return (
    <PageGate>
      <ChatWindow />
    </PageGate>
  );
}
