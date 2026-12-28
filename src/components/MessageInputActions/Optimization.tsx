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

const AutoMode = {
  key: 'auto',
  title: 'Auto',
  description: 'Automatically picks Fast, Balanced, Quality, or Deep via d3-mini.',
  icon: <Sparkles size={16} className="text-af-accent-500 dark:text-af-accent-500" />,
};

const OptimizationModes = [
  AutoMode,
  {
    key: 'fast',
    title: 'Fast',
    description: 'Quick 1-hop lookup and concise summary.',
    icon: <Zap size={16} className="text-af-status-warning" />,
  },
  {
    key: 'balanced',
    title: 'Balanced',
    description: 'Focused multi-angle research with up to 2 subagents.',
    icon: <Sliders size={16} className="text-af-status-success" />,
  },
  {
    key: 'quality',
    title: 'Quality',
    description: 'Thorough parallel research with up to 4 subagents.',
    icon: (
      <Star
        size={16}
        className="text-af-accent-500 dark:text-af-accent-500 fill-af-accent-500/20 dark:fill-af-accent-500"
      />
    ),
  },
  {
    key: 'deep',
    title: 'Deep',
    description: 'Long-horizon async subagents, verification pass, and full report.',
    icon: <Microscope size={16} className="text-af-status-info dark:text-af-status-info" />,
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
    OptimizationModes.find((mode) => mode.key === normalizedMode) || AutoMode;

  return (
    <Popover className="relative w-full max-w-60 md:max-w-md lg:max-w-lg">
      {({ open }) => (
        <>
          <PopoverButton
            type="button"
            title={`Effort: ${activeMode.title}`}
            className="p-2 text-af-dark-primary/50 dark:text-af-light-primary/50 rounded-xl hover:bg-light-secondary dark:hover:bg-dark-secondary active:scale-95 transition duration-200 hover:text-af-dark-primary dark:hover:text-af-light-primary focus:outline-none"
          >
            <div className="flex flex-row items-center space-x-1">
              {activeMode.icon}
              <span className="text-xs font-medium text-af-dark-primary/70 dark:text-af-light-primary/70 hidden sm:inline">
                {activeMode.title}
              </span>
              {((normalizedMode === 'deep' && reviewPlanFirst) ||
                (normalizedMode !== 'fast' && disableTimeouts)) && (
                <span
                  className="w-1.5 h-1.5 rounded-full bg-af-status-info"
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
                      <div className="flex flex-row justify-between items-center w-full text-af-dark-primary dark:text-af-light-primary">
                        <div className="flex flex-row items-center space-x-1.5">
                          {mode.icon}
                          <p className="text-xs font-medium">{mode.title}</p>
                        </div>
                        {mode.key === 'deep' && (
                          <span className="bg-af-status-info/20 border border-af-status-info/40 px-1.5 rounded-full text-xs text-af-status-info dark:text-af-status-info">
                            Multi-Agent
                          </span>
                        )}
                      </div>
                      <p className="text-af-dark-primary/70 dark:text-af-light-primary/70 text-xs">
                        {mode.description}
                      </p>
                    </PopoverButton>
                  ))}

                  {normalizedMode === 'deep' && (
                    <div className="pt-2 mt-1 border-t border-light-200 dark:border-dark-200 px-2 pb-1 flex items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-medium text-af-dark-primary dark:text-af-light-primary">
                          Review plan first
                        </p>
                        <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55">
                          Pause for approval before dispatching subagents
                        </p>
                      </div>
                      <Switch
                        checked={reviewPlanFirst}
                        onChange={setReviewPlanFirst}
                        className="group relative flex h-5 w-9 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/15 p-0.5 transition-colors data-[checked]:bg-af-status-info"
                      >
                        <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow transition group-data-[checked]:translate-x-4" />
                      </Switch>
                    </div>
                  )}

                  {normalizedMode !== 'fast' && (
                    <div className="pt-2 mt-1 border-t border-light-200 dark:border-dark-200 px-2 pb-1 flex items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-medium text-af-dark-primary dark:text-af-light-primary">
                          Disable timeouts
                        </p>
                        <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55">
                          Let long-horizon subagents run without wall-clock caps
                        </p>
                      </div>
                      <Switch
                        checked={disableTimeouts}
                        onChange={setDisableTimeouts}
                        className="group relative flex h-5 w-9 shrink-0 cursor-pointer rounded-full bg-light-200 dark:bg-af-light-primary/15 p-0.5 transition-colors data-[checked]:bg-af-status-warning"
                      >
                        <span className="pointer-events-none inline-block size-4 translate-x-0 rounded-full bg-af-light-primary shadow transition group-data-[checked]:translate-x-4" />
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
