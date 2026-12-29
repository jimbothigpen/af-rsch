'use client';

import EmptyChatMessageInput from './EmptyChatMessageInput';
import Link from 'next/link';
import { EmptyState, ThemeToggleButton } from '@agent-fabric/core/ui';
import { Settings, Smartphone } from 'lucide-react';

const EmptyChat = () => {
  return (
    <div className="relative">
      <div className="absolute right-4 top-4 z-10 flex flex-row items-center gap-2">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- binary APK download endpoint */}
        <a
          href="/api/downloads/android"
          title="Download Android App (APK)"
          aria-label="Download Android App (APK)"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-af-dark-primary/70 dark:text-af-light-primary/70 hover:text-af-accent-600 dark:hover:text-af-accent-500 hover:bg-light-secondary dark:hover:bg-dark-secondary border border-light-200 dark:border-dark-200 transition"
        >
          <Smartphone size={15} className="text-af-accent-500" />
          <span className="hidden sm:inline">Android APK</span>
        </a>
        <ThemeToggleButton />
        <Link href="/settings" aria-label="Settings" className="lg:hidden">
          <Settings size={18} />
        </Link>
      </div>
      <div className="flex flex-col items-center justify-center min-h-screen max-w-screen-sm mx-auto px-2 pb-24 lg:pb-6 space-y-4">
        <div className="flex flex-col items-center justify-center w-full space-y-8">
          <EmptyState title="Research begins here." className="w-full" />
          <EmptyChatMessageInput />
        </div>
      </div>
    </div>
  );
};

export default EmptyChat;
