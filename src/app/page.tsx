import ChatWindow from '@/components/ChatWindow';
import { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Chat - af-rsch',
  description: 'AI-powered web and knowledge research with af-rsch.',
};

const Home = () => {
  return <ChatWindow />;
};

export default Home;
