'use client';

import { useState } from 'react';
import { Button, toast } from '@agent-fabric/core/ui';
import { Check, Sparkles } from 'lucide-react';

const CopyAgenticDigest = ({ digest }: { digest: string }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(digest);
      setCopied(true);
      toast.success('Copied Agentic Digest.');
      setTimeout(() => setCopied(false), 1000);
    } catch {
      toast.error('Failed to copy Agentic Digest.');
    }
  };

  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      title={copied ? 'Copied Agentic Digest' : 'Copy Agentic Digest'}
      aria-label={copied ? 'Copied Agentic Digest' : 'Copy Agentic Digest'}
      onClick={handleCopy}
      className="rounded-full p-2"
    >
      {copied ? (
        <Check size={16} className="text-af-accent-500" aria-hidden="true" />
      ) : (
        <Sparkles size={16} aria-hidden="true" />
      )}
    </Button>
  );
};

export default CopyAgenticDigest;
