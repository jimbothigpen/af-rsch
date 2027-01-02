'use client';

import Navbar from './Navbar';
import Chat from './Chat';
import EmptyChat from './EmptyChat';
import NextError from 'next/error';
import { useChat } from '@/lib/hooks/useChat';
import Link from 'next/link';
import { Settings } from 'lucide-react';
import { Block } from '@/lib/types';
import { EmptyState, RequestState, ThemeToggleButton } from '@agent-fabric/core/ui';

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
  const { hasError, missingChatModel, notFound, messages, isReady } = useChat();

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

  if (missingChatModel) {
    return (
      <div className="relative">
        <div className="absolute right-4 top-4 z-10 flex flex-row items-center gap-2">
          <ThemeToggleButton />
          <Link href="/settings" aria-label="Settings" className="lg:hidden">
            <Settings size={18} />
          </Link>
        </div>
        <div className="flex flex-col items-center justify-center min-h-screen max-w-screen-sm mx-auto px-4 pb-24 lg:pb-6">
          <EmptyState
            icon={<Settings className="w-6 h-6" />}
            title="No chat model configured"
            description="Configure a model provider and chat model in Settings to start researching."
            className="w-full"
            action={
              <Link
                href="/settings"
                className="inline-flex items-center gap-2 rounded-af bg-af-accent-600 px-4 py-2 text-sm font-medium text-white hover:bg-af-accent-500 transition"
              >
                <Settings size={15} />
                <span>Go to Settings</span>
              </Link>
            }
          />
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
