'use client';

import ChatWindow from '@/components/ChatWindow';
import PageGate from '@/components/Auth/PageGate';

export default function Page() {
  return (
    <PageGate>
      <ChatWindow />
    </PageGate>
  );
}
