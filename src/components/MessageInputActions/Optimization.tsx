import { ChevronDown, Microscope, Sliders, Sparkles, Star, Zap } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  Popover,
  PopoverButton,
  PopoverPanel,
  Switch,
} from '@headlessui/react';
import { useChat } from '@/lib/hooks/useChat';
import { AnimatePresence, motion } from 'motion/react';

const OptimizationModes = [
  {
    key: 'auto',
    title: 'Auto',
    description: 'Automatically picks Fast, Balanced, Quality, or Deep via d3-mini.',
    icon: <Sparkles size={16} className="text-sky-500 dark:text-sky-400" />,
  },
  {
    key: 'fast',
    title: 'Fast',
    description: 'Quick 1-hop lookup and concise summary.',
    icon: <Zap size={16} className="text-[#FF9800]" />,
  },
  {
    key: 'balanced',
    title: 'Balanced',
    description: 'Focused multi-angle research with up to 2 subagents.',
    icon: <Sliders size={16} className="text-[#4CAF50]" />,
  },
  {
    key: 'quality',
    title: 'Quality',
    description: 'Thorough parallel research with up to 4 subagents.',
    icon: (
      <Star
        size={16}
        className="text-[#2196F3] dark:text-[#BBDEFB] fill-[#BBDEFB] dark:fill-[#2196F3]"
      />
    ),
  },
  {
    key: 'deep',
    title: 'Deep',
    description: 'Long-horizon async subagents, verification pass, and full report.',
    icon: <Microscope size={16} className="text-violet-500 dark:text-violet-400" />,
  },
];

const Optimization = ({
  placement = 'bottom',
}: {
  placement?: 'top' | 'bottom';
} = {}) => {
  const {
    optimizationMode,
    setOptimizationMode,
    reviewPlanFirst,
    setReviewPlanFirst,
    disableTimeouts,
    setDisableTimeouts,
  } = useChat();

  const normalizedMode =
    optimizationMode === 'speed' ? 'fast' : optimizationMode;
  const activeMode =
    OptimizationModes.find((mode) => mode.key === normalizedMode) ||
    OptimizationModes[0];

  return (
    <Popover className="relative w-full max-w-[15rem] md:max-w-md lg:max-w-lg">
      {({ open }) => (
        <>
          <PopoverButton
            type="button"
            title={`Effort: ${activeMode.title}`}
            className="p-2 text-black/50 dark:text-white/50 rounded-xl hover:bg-light-secondary dark:hover:bg-dark-secondary active:scale-95 transition duration-200 hover:text-black dark:hover:text-white focus:outline-none"
          >
            <div className="flex flex-row items-center space-x-1">
              {activeMode.icon}
              <span className="text-xs font-medium text-black/70 dark:text-white/70 hidden sm:inline">
                {activeMode.title}
              </span>
              {((normalizedMode === 'deep' && reviewPlanFirst) ||
                (normalizedMode !== 'fast' && disableTimeouts)) && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-violet-500"
                  title="Custom deep-research options enabled"
                />
              )}
              <ChevronDown
                size={16}
                className={cn(
                  open ? 'rotate-180' : 'rotate-0',
                  'transition duration:200',
                )}
              />
            </div>
          </PopoverButton>
          <AnimatePresence>
            {open && (
              <PopoverPanel
                className={cn(
                  'absolute z-20 w-72',
                  placement === 'top' ? 'bottom-full mb-2 right-0' : 'left-0 mt-1',
                )}
                static
              >
                <motion.div
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  transition={{ duration: 0.1, ease: 'easeOut' }}
                  className={cn(
                    'flex flex-col space-y-1.5 bg-light-primary dark:bg-dark-primary border rounded-lg border-light-200 dark:border-dark-200 w-full p-2 shadow-lg',
                    placement === 'top' ? 'origin-bottom-right' : 'origin-top-left',
                  )}
                >
                  {OptimizationModes.map((mode) => (
                    <PopoverButton
                      onClick={() => setOptimizationMode(mode.key)}
                      key={mode.key}
                      className={cn(
                        'p-2 rounded-lg flex flex-col items-start justify-start text-start space-y-1 duration-200 cursor-pointer transition focus:outline-none',
                        normalizedMode === mode.key
                          ? 'bg-light-secondary dark:bg-dark-secondary'
                          : 'hover:bg-light-secondary dark:hover:bg-dark-secondary',
                      )}
                    >
                      <div className="flex flex-row justify-between items-center w-full text-black dark:text-white">
                        <div className="flex flex-row items-center space-x-1.5">
                          {mode.icon}
                          <p className="text-xs font-medium">{mode.title}</p>
                        </div>
                        {mode.key === 'deep' && (
                          <span className="bg-violet-500/20 border border-violet-500/40 px-1.5 rounded-full text-[10px] text-violet-600 dark:text-violet-300">
                            Multi-Agent
                          </span>
                        )}
                      </div>
                      <p className="text-black/70 dark:text-white/70 text-xs">
                        {mode.description}
                      </p>
                    </PopoverButton>
                  ))}

                  {normalizedMode === 'deep' && (
                    <div className="pt-2 mt-1 border-t border-light-200 dark:border-dark-200 px-2 pb-1 flex items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-medium text-black dark:text-white">
                          Review plan first
                        </p>
                        <p className="text-[11px] text-black/55 dark:text-white/55">
                          Pause for approval before dispatching subagents
                        </p>
                      </div>
                      <Switch
                        checked={reviewPlanFirst}
                        onChange={setReviewPlanFirst}
                        className="group relative flex h-5 w-9 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-white/15 p-0.5 transition-colors data-[checked]:bg-violet-500"
                      >
                        <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-white shadow transition group-data-[checked]:translate-x-4" />
                      </Switch>
                    </div>
                  )}

                  {normalizedMode !== 'fast' && (
                    <div className="pt-2 mt-1 border-t border-light-200 dark:border-dark-200 px-2 pb-1 flex items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-medium text-black dark:text-white">
                          Disable timeouts
                        </p>
                        <p className="text-[11px] text-black/55 dark:text-white/55">
                          Let long-horizon subagents run without wall-clock caps
                        </p>
                      </div>
                      <Switch
                        checked={disableTimeouts}
                        onChange={setDisableTimeouts}
                        className="group relative flex h-5 w-9 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-white/15 p-0.5 transition-colors data-[checked]:bg-amber-500"
                      >
                        <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-white shadow transition group-data-[checked]:translate-x-4" />
                      </Switch>
                    </div>
                  )}
                </motion.div>
              </PopoverPanel>
            )}
          </AnimatePresence>
        </>
      )}
    </Popover>
  );
};

export default Optimization;
