'use client';

import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { ThemeToggleButton } from '@agent-fabric/core/ui';
import Link from 'next/link';
import { Settings } from 'lucide-react';

interface PageHeaderProps {
  icon: LucideIcon;
  title: string;
  description: string;
  actions?: React.ReactNode;
}

export default function PageHeader({
  icon: Icon,
  title,
  description,
  actions,
}: PageHeaderProps) {
  return (
    <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-5 border-b border-light-200 dark:border-dark-200">
      <div className="flex items-start justify-between gap-3 min-w-0">
        <div className="flex items-start gap-3 min-w-0">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-af-accent-500/10 border border-af-accent-500/20 text-af-accent-500 mt-0.5">
            <Icon className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight text-af-dark-primary dark:text-af-light-primary leading-tight">
              {title}
            </h1>
            <p className="text-sm text-af-dark-primary/60 dark:text-af-light-primary/60 mt-1 leading-relaxed">
              {description}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 lg:hidden shrink-0">
          <ThemeToggleButton />
          <Link href="/settings" aria-label="Settings" className="lg:hidden">
            <Settings size={18} />
          </Link>
        </div>
      </div>

      {actions && (
        <div className="flex items-center gap-2 shrink-0 sm:self-center">
          {actions}
        </div>
      )}
    </header>
  );
}
