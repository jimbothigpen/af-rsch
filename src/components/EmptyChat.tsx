'use client';

import EmptyChatMessageInput from './EmptyChatMessageInput';
import SettingsButtonMobile from '@/components/Settings/SettingsButtonMobile';
import ThemeToggleButton from '@/components/theme/ThemeToggleButton';

const EmptyChat = () => {
  return (
    <div className="relative">
      <div className="absolute right-4 top-4 z-10 flex flex-row items-center gap-2">
        <ThemeToggleButton />
        <SettingsButtonMobile />
      </div>
      <div className="flex flex-col items-center justify-center min-h-screen max-w-screen-sm mx-auto px-2 pb-24 lg:pb-6 space-y-4">
        <div className="flex flex-col items-center justify-center w-full space-y-8">
          <h1 className="text-black/85 dark:text-white/90 text-3xl sm:text-4xl font-semibold tracking-tight -mt-8 text-center">
            Research begins here.
          </h1>
          <EmptyChatMessageInput />
        </div>
      </div>
    </div>
  );
};

export default EmptyChat;
