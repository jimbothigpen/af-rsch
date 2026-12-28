'use client';

import { useState } from 'react';
import { Button } from '@agent-fabric/core/ui';
import { ChevronDown, ChevronUp, BrainCircuit } from 'lucide-react';

interface ThinkBoxProps {
  content: string;
  thinkingEnded: boolean;
}

const ThinkBox = ({ content, thinkingEnded }: ThinkBoxProps) => {
  const [isExpanded, setIsExpanded] = useState(!thinkingEnded);
  const [previousThinkingEnded, setPreviousThinkingEnded] = useState(thinkingEnded);

  if (previousThinkingEnded !== thinkingEnded) {
    setPreviousThinkingEnded(thinkingEnded);
    setIsExpanded(!thinkingEnded);
  }

  return (
    <div className="my-4 bg-light-secondary/50 dark:bg-dark-secondary/50 rounded-xl border border-light-200 dark:border-dark-200 overflow-hidden">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        aria-expanded={isExpanded}
        onClick={() => setIsExpanded(!isExpanded)}
        className="w-full justify-between px-4 py-1.5"
      >
        <div className="flex items-center space-x-2">
          <BrainCircuit
            size={20}
            className="text-af-status-info"
          />
          <p className="font-medium text-sm">Thinking Process</p>
        </div>
        {isExpanded ? (
          <ChevronUp size={18} aria-hidden="true" />
        ) : (
          <ChevronDown size={18} aria-hidden="true" />
        )}
      </Button>

      {isExpanded && (
        <div className="px-4 py-3 text-af-dark-primary/80 dark:text-af-light-primary/80 text-sm border-t border-light-200 dark:border-dark-200 bg-light-100/50 dark:bg-dark-100/50 whitespace-pre-wrap">
          {content}
        </div>
      )}
    </div>
  );
};

export default ThinkBox;
