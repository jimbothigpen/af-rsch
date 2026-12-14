'use client';

import { useSyncExternalStore } from 'react';
import { Moon, Sun } from 'lucide-react';
import { useTheme } from '@agent-fabric/core/ui';
import { cn } from '@/lib/utils';

const subscribe = () => () => {};

export default function ThemeToggleButton({
  className,
  size = 18,
}: {
  className?: string;
  size?: number;
}) {
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  const { resolved: resolvedTheme, setMode: setTheme } = useTheme();

  if (!mounted) {
    return (
      <div
        className={cn('p-2 rounded-xl w-9 h-9', className)}
        aria-hidden="true"
      />
    );
  }

  const isDark = resolvedTheme === 'dark';
  const nextTheme = isDark ? 'light' : 'dark';

  const handleToggle = () => {
    setTheme(nextTheme);
    try {
      localStorage.setItem('theme', nextTheme);
    } catch {
      // ignore storage errors
    }
  };

  return (
    <button
      type="button"
      onClick={handleToggle}
      title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      className={cn(
        'p-2 rounded-xl text-af-dark-primary/60 dark:text-af-light-primary/60 hover:text-af-dark-primary dark:hover:text-af-light-primary hover:bg-light-200 dark:hover:bg-dark-200 active:scale-95 transition duration-200',
        className,
      )}
    >
      {isDark ? <Sun size={size} /> : <Moon size={size} />}
    </button>
  );
}
