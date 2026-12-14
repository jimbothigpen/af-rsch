'use client';

import { useState } from 'react';
import { Check, Sparkles } from 'lucide-react';
import { toast } from 'sonner';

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
    <button
      type="button"
      title="Copy Agentic Digest"
      aria-label="Copy Agentic Digest"
      onClick={handleCopy}
      className="p-2 text-af-dark-primary/70 dark:text-af-light-primary/70 rounded-full hover:bg-light-secondary dark:hover:bg-dark-secondary transition duration-200 hover:text-af-dark-primary dark:hover:text-af-light-primary"
    >
      {copied ? (
        <Check size={16} className="text-af-accent-500" aria-hidden="true" />
      ) : (
        <Sparkles size={16} aria-hidden="true" />
      )}
    </button>
  );
};

export default CopyAgenticDigest;
