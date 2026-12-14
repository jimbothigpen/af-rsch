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
          ? 'bg-af-status-success/15 text-af-status-success dark:text-af-status-success border border-af-status-success/30'
          : 'text-af-dark-primary/50 dark:text-af-light-primary/50 hover:bg-light-200 hover:dark:bg-dark-200 hover:text-af-dark-primary dark:hover:text-af-light-primary',
      )}
    >
      {piiScrub ? <ShieldCheck size={15} /> : <ShieldOff size={15} />}
      <span className="hidden sm:inline text-xs font-medium">PII</span>
    </button>
  );
};

export default PiiToggle;
