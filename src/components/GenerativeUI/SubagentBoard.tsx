'use client';

import React, { useState } from 'react';
import {
  Ban,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  Database,
  Globe,
  Loader2,
  RotateCcw,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import type { SubagentBoardBlockData, SubagentBoardItem } from '@/lib/types';
import { cn } from '@/lib/utils';

const SPECIALIST_META: Record<
  SubagentBoardItem['specialist'],
  { label: string; icon: React.ReactNode; badgeCls: string }
> = {
  web_researcher: {
    label: 'Web',
    icon: <Globe className="w-3.5 h-3.5" />,
    badgeCls: 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500',
  },
  academic_analyst: {
    label: 'Academic',
    icon: <BookOpen className="w-3.5 h-3.5" />,
    badgeCls: 'bg-af-status-info/15 text-af-status-info dark:text-af-status-info',
  },
  kb_and_mcp: {
    label: 'KB & MCP',
    icon: <Database className="w-3.5 h-3.5" />,
    badgeCls: 'bg-af-status-success/15 text-af-status-success dark:text-af-status-success',
  },
  fact_verifier: {
    label: 'Verifier',
    icon: <ShieldCheck className="w-3.5 h-3.5" />,
    badgeCls: 'bg-af-status-info/15 text-af-status-info dark:text-af-status-info',
  },
};

function formatDuration(startedAt?: string, finishedAt?: string): string {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

export default function SubagentBoard({
  data,
  isLive,
}: {
  data: SubagentBoardBlockData;
  isLive?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  const [openSummaries, setOpenSummaries] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const subagents = data.subagents || [];
  const runningCount = subagents.filter((s) => s.status === 'running').length;
  const completedCount = subagents.filter((s) => s.status === 'completed').length;

  const handleCancelSubagent = async (subagentId: string) => {
    setBusyId(subagentId);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(data.jobId)}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel_subagent', subagentId }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        toast.error((j.message ?? j.error) || 'Could not cancel subagent');
      }
    } catch {
      toast.error('Network error cancelling subagent');
    } finally {
      setBusyId(null);
    }
  };

  const handleRetrySubagent = async (subagentId: string) => {
    setBusyId(subagentId);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(data.jobId)}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retry_subagent', subagentId }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) {
        toast.error((j.message ?? j.error) || 'Could not retry subagent');
      } else {
        toast.success('Retrying subagent...');
      }
    } catch {
      toast.error('Network error retrying subagent');
    } finally {
      setBusyId(null);
    }
  };

  if (subagents.length === 0) return null;

  return (
    <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-4 py-2.5 text-left"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Cpu className="w-4 h-4 text-af-dark-primary/60 dark:text-af-light-primary/60 shrink-0" />
          <span className="text-xs font-semibold uppercase tracking-wider text-af-dark-primary/70 dark:text-af-light-primary/70">
            Subagents
          </span>
          <span className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
            {completedCount}/{subagents.length} done
            {runningCount > 0 ? ` · ${runningCount} active` : ''}
          </span>
          <span className="text-xs px-1.5 py-0.5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10 text-af-dark-primary/50 dark:text-af-light-primary/50">
            max {data.maxConcurrency} concurrent
          </span>
        </div>
        {expanded ? (
          <ChevronUp className="w-4 h-4 text-af-dark-primary/40 dark:text-af-light-primary/40 shrink-0" />
        ) : (
          <ChevronDown className="w-4 h-4 text-af-dark-primary/40 dark:text-af-light-primary/40 shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 px-3 pb-3 pt-1 border-t border-light-200/70 dark:border-dark-200/70">
          {subagents.map((sub) => {
            const meta =
              SPECIALIST_META[sub.specialist] || SPECIALIST_META.web_researcher;
            const canCancel =
              isLive && (sub.status === 'queued' || sub.status === 'running');
            const canRetry =
              isLive && (sub.status === 'failed' || sub.status === 'cancelled');
            const summaryOpen = Boolean(openSummaries[sub.id]);
            const duration = formatDuration(sub.startedAt, sub.finishedAt);

            return (
              <div
                key={sub.id}
                className="rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary p-3 space-y-1.5 flex flex-col justify-between"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full shrink-0',
                          meta.badgeCls,
                        )}
                      >
                        {meta.icon}
                        {meta.label}
                      </span>
                      {sub.status === 'running' && (
                        <Loader2 className="w-3.5 h-3.5 text-af-accent-500 animate-spin shrink-0" />
                      )}
                      {sub.status === 'queued' && (
                        <Clock className="w-3.5 h-3.5 text-af-status-warning shrink-0" />
                      )}
                      {sub.status === 'completed' && (
                        <CheckCircle2 className="w-3.5 h-3.5 text-af-status-success shrink-0" />
                      )}
                      {sub.status === 'failed' && (
                        <XCircle className="w-3.5 h-3.5 text-af-status-error shrink-0" />
                      )}
                      {sub.status === 'cancelled' && (
                        <Ban className="w-3.5 h-3.5 text-af-light-300 shrink-0" />
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-xs font-mono text-af-dark-primary/45 dark:text-af-light-primary/45">
                        {sub.stepsUsed}/{sub.maxSteps}
                        {duration ? ` · ${duration}` : ''}
                      </span>
                      {canCancel && (
                        <button
                          type="button"
                          disabled={busyId === sub.id}
                          onClick={() => handleCancelSubagent(sub.id)}
                          title="Cancel subagent"
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs font-medium border border-af-dark-primary/15 dark:border-af-light-primary/20 text-af-dark-primary/65 dark:text-af-light-primary/70 hover:text-af-status-error dark:hover:text-af-status-error hover:border-af-status-error/40 hover:bg-af-status-error/10 transition"
                        >
                          <X className="w-3 h-3" />
                          Cancel
                        </button>
                      )}
                      {canRetry && (
                        <button
                          type="button"
                          disabled={busyId === sub.id}
                          onClick={() => handleRetrySubagent(sub.id)}
                          title="Retry subagent"
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-xs font-medium border border-af-dark-primary/15 dark:border-af-light-primary/20 text-af-dark-primary/65 dark:text-af-light-primary/70 hover:text-af-accent-600 dark:hover:text-af-accent-500 hover:border-af-accent-500/40 hover:bg-af-accent-500/10 transition"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Retry
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="text-xs font-medium text-af-dark-primary/85 dark:text-af-light-primary/85 line-clamp-2">
                    {sub.goal}
                  </p>

                  {sub.currentActivity && sub.status !== 'completed' && (
                    <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 truncate">
                      {sub.currentActivity}
                    </p>
                  )}

                  {sub.error && (
                    <p className="text-xs text-af-status-error line-clamp-2">
                      {sub.error}
                    </p>
                  )}
                </div>

                {sub.summary && (
                  <div className="pt-1 border-t border-light-200/60 dark:border-dark-200/60">
                    <button
                      type="button"
                      onClick={() =>
                        setOpenSummaries((prev) => ({
                          ...prev,
                          [sub.id]: !prev[sub.id],
                        }))
                      }
                      className="text-xs text-af-accent-600 dark:text-af-accent-500 hover:underline"
                    >
                      {summaryOpen ? 'Hide findings' : 'View distilled findings'}
                    </button>
                    {summaryOpen && (
                      <p className="mt-1 text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 whitespace-pre-wrap max-h-40 overflow-y-auto">
                        {sub.summary}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
