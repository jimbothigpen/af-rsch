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
    badgeCls: 'bg-sky-500/15 text-sky-600 dark:text-sky-300',
  },
  academic_analyst: {
    label: 'Academic',
    icon: <BookOpen className="w-3.5 h-3.5" />,
    badgeCls: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300',
  },
  kb_and_mcp: {
    label: 'KB & MCP',
    icon: <Database className="w-3.5 h-3.5" />,
    badgeCls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300',
  },
  fact_verifier: {
    label: 'Verifier',
    icon: <ShieldCheck className="w-3.5 h-3.5" />,
    badgeCls: 'bg-violet-500/15 text-violet-600 dark:text-violet-300',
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
        toast.error(j.error || 'Could not cancel subagent');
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
        toast.error(j.error || 'Could not retry subagent');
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
          <Cpu className="w-4 h-4 text-black/60 dark:text-white/60 shrink-0" />
          <span className="text-xs font-semibold uppercase tracking-wider text-black/70 dark:text-white/70">
            Subagents
          </span>
          <span className="text-xs text-black/50 dark:text-white/50">
            {completedCount}/{subagents.length} done
            {runningCount > 0 ? ` · ${runningCount} active` : ''}
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-black/5 dark:bg-white/10 text-black/50 dark:text-white/50">
            max {data.maxConcurrency} concurrent
          </span>
        </div>
        {expanded ? (
          <ChevronUp className="w-4 h-4 text-black/40 dark:text-white/40 shrink-0" />
        ) : (
          <ChevronDown className="w-4 h-4 text-black/40 dark:text-white/40 shrink-0" />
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
                          'inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full shrink-0',
                          meta.badgeCls,
                        )}
                      >
                        {meta.icon}
                        {meta.label}
                      </span>
                      {sub.status === 'running' && (
                        <Loader2 className="w-3.5 h-3.5 text-sky-500 animate-spin shrink-0" />
                      )}
                      {sub.status === 'queued' && (
                        <Clock className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      )}
                      {sub.status === 'completed' && (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                      )}
                      {sub.status === 'failed' && (
                        <XCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />
                      )}
                      {sub.status === 'cancelled' && (
                        <Ban className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[10px] font-mono text-black/45 dark:text-white/45">
                        {sub.stepsUsed}/{sub.maxSteps}
                        {duration ? ` · ${duration}` : ''}
                      </span>
                      {canCancel && (
                        <button
                          type="button"
                          disabled={busyId === sub.id}
                          onClick={() => handleCancelSubagent(sub.id)}
                          title="Cancel subagent"
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium border border-black/15 dark:border-white/20 text-black/65 dark:text-white/70 hover:text-red-600 dark:hover:text-red-400 hover:border-red-500/40 hover:bg-red-500/10 transition"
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
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium border border-black/15 dark:border-white/20 text-black/65 dark:text-white/70 hover:text-sky-600 dark:hover:text-sky-400 hover:border-sky-500/40 hover:bg-sky-500/10 transition"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Retry
                        </button>
                      )}
                    </div>
                  </div>

                  <p className="text-xs font-medium text-black/85 dark:text-white/85 line-clamp-2">
                    {sub.goal}
                  </p>

                  {sub.currentActivity && sub.status !== 'completed' && (
                    <p className="text-[11px] text-black/55 dark:text-white/55 truncate">
                      {sub.currentActivity}
                    </p>
                  )}

                  {sub.error && (
                    <p className="text-[11px] text-red-500 line-clamp-2">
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
                      className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline"
                    >
                      {summaryOpen ? 'Hide findings' : 'View distilled findings'}
                    </button>
                    {summaryOpen && (
                      <p className="mt-1 text-[11px] text-black/70 dark:text-white/70 whitespace-pre-wrap max-h-40 overflow-y-auto">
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
