'use client';

import { Button } from '@agent-fabric/core/ui';
import { ShieldCheck, ShieldOff } from 'lucide-react';
import { useChat } from '@/lib/hooks/useChat';

const PiiToggle = () => {
  const { piiScrub, setPiiScrub } = useChat();
  const label = piiScrub
    ? 'PII filtering ON for outbound web search (click to disable)'
    : 'PII filtering OFF (click to enable for this request)';

  return (
    <Button
      type="button"
      variant={piiScrub ? 'primary' : 'secondary'}
      size="sm"
      aria-pressed={piiScrub}
      aria-label={label}
      title={label}
      onClick={() => setPiiScrub(!piiScrub)}
      className="gap-1"
    >
      {piiScrub ? <ShieldCheck size={15} /> : <ShieldOff size={15} />}
      <span className="hidden sm:inline text-xs font-medium">PII</span>
    </Button>
  );
};

export default PiiToggle;
