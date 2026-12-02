'use client';

import { Brain } from 'lucide-react';
import { Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import { AnimatePresence, motion } from 'motion/react';
import { ThinkingLevelValue, useChat } from '@/lib/hooks/useChat';
import { cn } from '@/lib/utils';

const LEVELS: { value: ThinkingLevelValue; label: string; hint: string }[] = [
  {
    value: 'auto',
    label: 'Auto',
    hint: 'Decision model picks Off / Low / Med / High per query',
  },
  { value: 'off', label: 'Off', hint: 'Minimal / no thinking tokens (fastest)' },
  { value: 'low', label: 'Low', hint: 'Brief reasoning effort' },
  { value: 'medium', label: 'Med', hint: 'Balanced reasoning effort' },
  { value: 'high', label: 'High', hint: 'Deep reasoning effort' },
];

const ThinkingLevel = () => {
  const { thinkingLevel, setThinkingLevel } = useChat();
  const currentIndex = Math.max(
    0,
    LEVELS.findIndex((l) => l.value === thinkingLevel),
  );
  const current = LEVELS[currentIndex];

  return (
    <Popover className="relative">
      {({ open }) => (
        <>
          <PopoverButton
            type="button"
            title={`Thinking level: ${current.label}`}
            className={cn(
              'flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs transition duration-200 active:scale-95 focus:outline-none',
              thinkingLevel === 'off'
                ? 'text-black/45 dark:text-white/45 hover:bg-light-200 hover:dark:bg-dark-200'
                : thinkingLevel === 'auto'
                  ? 'text-emerald-600 dark:text-emerald-400 hover:bg-light-200 hover:dark:bg-dark-200'
                  : 'text-sky-600 dark:text-sky-400 hover:bg-light-200 hover:dark:bg-dark-200',
            )}
          >
            <Brain size={15} />
            <span className="hidden sm:inline text-[11px] font-medium">
              {current.label}
            </span>
          </PopoverButton>
          <AnimatePresence>
            {open && (
              <PopoverPanel
                static
                className="absolute z-20 w-60 right-0 mt-1"
              >
                <motion.div
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  transition={{ duration: 0.1, ease: 'easeOut' }}
                  className="origin-top-right bg-light-primary dark:bg-dark-primary border rounded-lg border-light-200 dark:border-dark-200 p-3 shadow-lg space-y-2.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-black dark:text-white">
                      Thinking Level
                    </span>
                    <span className="text-[11px] text-sky-600 dark:text-sky-400 font-medium">
                      {current.label}
                    </span>
                  </div>

                  <input
                    type="range"
                    min={0}
                    max={LEVELS.length - 1}
                    step={1}
                    value={currentIndex}
                    onChange={(e) => {
                      const next = LEVELS[Number(e.target.value)];
                      if (next) setThinkingLevel(next.value);
                    }}
                    className="w-full accent-sky-500 cursor-pointer"
                  />

                  <div className="flex justify-between text-[10px] text-black/60 dark:text-white/60">
                    {LEVELS.map((l) => (
                      <button
                        key={l.value}
                        type="button"
                        onClick={() => setThinkingLevel(l.value)}
                        className={cn(
                          'px-1 py-0.5 rounded hover:text-black dark:hover:text-white',
                          l.value === thinkingLevel &&
                            'text-sky-600 dark:text-sky-400 font-semibold',
                        )}
                      >
                        {l.label}
                      </button>
                    ))}
                  </div>

                  <p className="text-[10px] text-black/50 dark:text-white/50 leading-snug">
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
