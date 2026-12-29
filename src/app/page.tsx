import ChatWindow from '@/components/ChatWindow';
import { Metadata } from 'next';
import PageGate from '@/components/Auth/PageGate';

export const metadata: Metadata = {
  title: 'Chat - af-rsch',
  description: 'AI-powered web and knowledge research with af-rsch.',
};

export default function Home() {
  return (
    <PageGate>
      <ChatWindow />
    </PageGate>
  );
}
