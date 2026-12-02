'use client';

import { ShieldCheck, ShieldOff } from 'lucide-react';
import { useChat } from '@/lib/hooks/useChat';
import { cn } from '@/lib/utils';

const PiiToggle = () => {
  const { piiScrub, setPiiScrub } = useChat();

  return (
    <button
      type="button"
      onClick={() => setPiiScrub(!piiScrub)}
      title={
        piiScrub
          ? 'PII filtering ON for outbound web search (click to disable)'
          : 'PII filtering OFF (click to enable for this request)'
      }
      className={cn(
        'flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs transition duration-200 active:scale-95',
        piiScrub
          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
          : 'text-black/50 dark:text-white/50 hover:bg-light-200 hover:dark:bg-dark-200 hover:text-black dark:hover:text-white',
      )}
    >
      {piiScrub ? <ShieldCheck size={15} /> : <ShieldOff size={15} />}
      <span className="hidden sm:inline text-[11px] font-medium">PII</span>
    </button>
  );
};

export default PiiToggle;
