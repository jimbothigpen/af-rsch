'use client';

import { Brain } from 'lucide-react';
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import { AnimatePresence, motion } from 'motion/react';
import { ThinkingLevelValue, useChat } from '@/lib/hooks/useChat';
import { Button, Input } from '@agent-fabric/core/ui';

type Level = { value: ThinkingLevelValue; label: string; hint: string };

const AUTO_LEVEL: Level = {
  value: 'auto',
  label: 'Auto',
  hint: 'Decision model picks Off / Low / Med / High per query',
};

const LEVELS: Level[] = [
  AUTO_LEVEL,
  {
    value: 'off',
    label: 'Off',
    hint: 'Minimal / no thinking tokens (fastest)',
  },
  { value: 'low', label: 'Low', hint: 'Brief reasoning effort' },
  { value: 'medium', label: 'Med', hint: 'Balanced reasoning effort' },
  { value: 'high', label: 'High', hint: 'Deep reasoning effort' },
];

const ThinkingLevel = () => {
  const { thinkingLevel, setThinkingLevel } = useChat();
  const current = LEVELS.find((l) => l.value === thinkingLevel) ?? AUTO_LEVEL;
  const currentIndex = LEVELS.indexOf(current);

  return (
    <Popover className="relative">
      {({ open }) => (
        <>
          <PopoverButton
            as={Button}
            variant="secondary"
            type="button"
            aria-label="Thinking level"
            title={`Thinking level: ${current.label}`}
            className="flex items-center gap-1 px-2 py-1.5 text-xs"
          >
            <Brain size={15} />
            <span className="hidden sm:inline text-xs font-medium">
              {current.label}
            </span>
          </PopoverButton>
          <AnimatePresence>
            {open && (
              <PopoverPanel static className="absolute z-20 w-60 right-0 mt-1">
                <motion.div
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.1, ease: 'easeOut' }}
                  className="origin-top-right bg-light-primary dark:bg-dark-primary border rounded-lg border-light-200 dark:border-dark-200 p-3 shadow-lg space-y-2.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-af-dark-primary dark:text-af-light-primary">
                      Thinking Level
                    </span>
                    <span className="text-xs text-af-accent-600 dark:text-af-accent-500 font-medium">
                      {current.label}
                    </span>
                  </div>

                  <Input
                    type="range"
                    aria-label="Thinking level"
                    min={0}
                    max={LEVELS.length - 1}
                    step={1}
                    value={currentIndex}
                    onChange={(e) => {
                      const next = LEVELS[Number(e.target.value)];
                      if (next) setThinkingLevel(next.value);
                    }}
                    className="w-full"
                  />

                  <div className="flex justify-between text-xs text-af-dark-primary/60 dark:text-af-light-primary/60">
                    {LEVELS.map((l) => (
                      <Button
                        key={l.value}
                        type="button"
                        variant={
                          l.value === thinkingLevel ? 'primary' : 'secondary'
                        }
                        aria-pressed={l.value === thinkingLevel}
                        onClick={() => setThinkingLevel(l.value)}
                        className="px-1 py-0.5 text-xs"
                      >
                        {l.label}
                      </Button>
                    ))}
                  </div>

                  <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50 leading-snug">
                    {current.hint}. Sends <code>reasoning_effort</code> to the
                    active model without switching models.
                  </p>
                </motion.div>
              </PopoverPanel>
            )}
          </AnimatePresence>
        </>
      )}
    </Popover>
  );
};

export default ThinkingLevel;
