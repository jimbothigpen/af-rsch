'use client';

import Navbar from './Navbar';
import Chat from './Chat';
import EmptyChat from './EmptyChat';
import NextError from 'next/error';
import { useChat } from '@/lib/hooks/useChat';
import Link from 'next/link';
import { Settings } from 'lucide-react';
import { Block } from '@/lib/types';
import { RequestState } from '@agent-fabric/core/ui';

export interface BaseMessage {
  chatId: string;
  messageId: string;
  createdAt: Date;
}

export interface Message extends BaseMessage {
  backendId: string;
  query: string;
  responseBlocks: Block[];
  agenticDigest?: string | null;
  status: 'answering' | 'completed' | 'error';
}

export interface File {
  fileName: string;
  fileExtension: string;
  fileId: string;
}

export interface Widget {
  widgetType: string;
  params: {
    expression: string;
    result: number;
    [key: string]: unknown;
  };
}

const ChatWindow = () => {
  const { hasError, notFound, messages, isReady } = useChat();

  if (hasError) {
    return (
      <div className="relative">
        <div className="absolute w-full flex flex-row items-center justify-end mr-5 mt-5">
          <Link href="/settings" aria-label="Settings" className="lg:hidden">
            <Settings size={18} />
          </Link>
        </div>
        <div className="flex flex-col items-center justify-center min-h-screen">
          <RequestState error="Failed to connect to the server. Please try again later." />
        </div>
      </div>
    );
  }

  return isReady ? (
    notFound ? (
      <NextError statusCode={404} />
    ) : (
      <div>
        {messages.length > 0 ? (
          <>
            <Navbar />
            <Chat />
          </>
        ) : (
          <EmptyChat />
        )}
      </div>
    )
  ) : (
    <div className="flex items-center justify-center min-h-screen w-full">
      <RequestState loading />
    </div>
  );
};

export default ChatWindow;
