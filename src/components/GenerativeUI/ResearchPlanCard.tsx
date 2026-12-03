'use client';

import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Loader2,
  Play,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ResearchPlanBlockData, ResearchPlanStep } from '@/lib/types';
import { cn } from '@/lib/utils';

const STATUS_BADGE: Record<
  ResearchPlanBlockData['status'],
  { label: string; cls: string }
> = {
  planning: {
    label: 'Planning',
    cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30',
  },
  awaiting_approval: {
    label: 'Awaiting Approval',
    cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30',
  },
  running: {
    label: 'Running',
    cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30',
  },
  verifying: {
    label: 'Verifying',
    cls: 'bg-violet-500/15 text-violet-600 dark:text-violet-300 border-violet-500/30',
  },
  synthesizing: {
    label: 'Synthesizing',
    cls: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 border-indigo-500/30',
  },
  completed: {
    label: 'Completed',
    cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30',
  },
  cancelled: {
    label: 'Cancelled',
    cls: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300 border-zinc-500/30',
  },
  failed: {
    label: 'Failed',
    cls: 'bg-red-500/15 text-red-600 dark:text-red-300 border-red-500/30',
  },
};

const SPECIALIST_LABEL: Record<string, string> = {
  web_researcher: 'Web',
  academic_analyst: 'Academic',
  kb_and_mcp: 'KB & MCP',
  fact_verifier: 'Verifier',
};

const StepIcon = ({ status }: { status: ResearchPlanStep['status'] }) => {
  switch (status) {
    case 'completed':
      return <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />;
    case 'running':
      return <Loader2 className="w-4 h-4 text-sky-500 animate-spin shrink-0" />;
    case 'failed':
      return <XCircle className="w-4 h-4 text-red-500 shrink-0" />;
    case 'skipped':
      return <ShieldAlert className="w-4 h-4 text-zinc-400 shrink-0" />;
    default:
      return <Circle className="w-4 h-4 text-black/30 dark:text-white/30 shrink-0" />;
  }
};

export default function ResearchPlanCard({
  data,
  isLive,
}: {
  data: ResearchPlanBlockData;
  isLive?: boolean;
}) {
  const [expanded, setExpanded] = useState(true);
  const [editableSteps, setEditableSteps] = useState<ResearchPlanStep[]>(
    data.steps || [],
  );
  const [submitting, setSubmitting] = useState(false);
  const [steerText, setSteerText] = useState('');

  useEffect(() => {
    if (!data.awaitingApproval) {
      setEditableSteps(data.steps || []);
    }
  }, [data.steps, data.awaitingApproval]);

  const badge = STATUS_BADGE[data.status] || STATUS_BADGE.running;
  const completedCount = (data.steps || []).filter(
    (s) => s.status === 'completed',
  ).length;
  const isActive =
    isLive &&
    (data.status === 'planning' ||
      data.status === 'running' ||
      data.status === 'verifying');

  const sendControl = async (payload: Record<string, any>) => {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(data.jobId)}/control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error || 'Failed to update research job');
        return false;
      }
      return true;
    } catch {
      toast.error('Network error sending control action');
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprove = async () => {
    const cleaned = editableSteps
      .map((s, idx) => ({
        ...s,
        id: s.id || `s${idx + 1}`,
        title: s.title.trim(),
      }))
      .filter((s) => s.title.length > 0);
    if (cleaned.length === 0) {
      toast.error('Add at least one research step before approving.');
      return;
    }
    await sendControl({
      action: 'approve_plan',
      editedPlan: { title: data.title, steps: cleaned },
    });
  };

  const handleSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!steerText.trim()) return;
    const ok = await sendControl({
      action: 'steer',
      instruction: steerText.trim(),
    });
    if (ok) {
      toast.success('Steering instruction queued for next turn.');
      setSteerText('');
    }
  };

  return (
    <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/60 dark:bg-dark-secondary/60 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-4 py-3">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 text-left min-w-0 flex-1"
        >
          <Sparkles className="w-4 h-4 text-sky-500 shrink-0" />
          <span className="text-sm font-medium text-black dark:text-white truncate">
            {data.title || 'Research Plan'}
          </span>
          <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-black/5 dark:bg-white/10 text-black/60 dark:text-white/60 shrink-0">
            {data.effort}
          </span>
          <span
            className={cn(
              'text-[10px] font-medium px-2 py-0.5 rounded-full border shrink-0',
              badge.cls,
            )}
          >
            {badge.label}
          </span>
          <span className="text-xs text-black/50 dark:text-white/50 shrink-0">
            {completedCount}/{data.steps?.length || 0}
          </span>
          {expanded ? (
            <ChevronUp className="w-4 h-4 text-black/40 dark:text-white/40 ml-auto shrink-0" />
          ) : (
            <ChevronDown className="w-4 h-4 text-black/40 dark:text-white/40 ml-auto shrink-0" />
          )}
        </button>

        {isActive && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => sendControl({ action: 'cancel' })}
            title="Cancel research job"
            className="px-2 py-1 rounded-md text-xs border border-red-500/30 text-red-600 dark:text-red-400 hover:bg-red-500/10 transition flex items-center gap-1 shrink-0"
          >
            <Square className="w-3 h-3 fill-current" />
            Stop
          </button>
        )}
      </div>

      {expanded && (
        <div className="px-4 pb-3 space-y-2 border-t border-light-200/70 dark:border-dark-200/70 pt-2.5">
          {data.awaitingApproval ? (
            <div className="space-y-2">
              <p className="text-xs text-black/70 dark:text-white/70">
                Review or edit the research steps below, then approve to launch subagents.
              </p>
              {editableSteps.map((step, idx) => (
                <div key={step.id || idx} className="flex items-center gap-2">
                  <span className="text-[11px] font-mono text-black/40 dark:text-white/40 w-5">
                    {idx + 1}.
                  </span>
                  <input
                    value={step.title}
                    onChange={(e) => {
                      const next = [...editableSteps];
                      next[idx] = { ...step, title: e.target.value };
                      setEditableSteps(next);
                    }}
                    className="flex-1 rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-2.5 py-1.5 text-xs text-black dark:text-white focus:outline-none focus:border-sky-500"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setEditableSteps((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="p-1.5 text-black/40 hover:text-red-500 transition"
                    title="Remove step"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={() =>
                    setEditableSteps((prev) => [
                      ...prev,
                      {
                        id: `s${prev.length + 1}`,
                        title: '',
                        specialist: 'web_researcher',
                        status: 'pending',
                      },
                    ])
                  }
                  className="text-xs text-sky-600 dark:text-sky-400 hover:underline flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add step
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => sendControl({ action: 'cancel' })}
                    className="px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 text-black/70 dark:text-white/70 hover:bg-light-200 dark:hover:bg-dark-200 transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleApprove}
                    className="px-3 py-1.5 rounded-lg text-xs bg-sky-500 text-white font-medium hover:opacity-90 transition flex items-center gap-1.5"
                  >
                    {submitting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Play className="w-3 h-3 fill-current" />
                    )}
                    Approve &amp; Run
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <ul className="space-y-1.5">
              {(data.steps || []).map((step) => (
                <li
                  key={step.id}
                  className="flex items-start gap-2 text-xs text-black/80 dark:text-white/80"
                >
                  <div className="mt-0.5">
                    <StepIcon status={step.status} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={cn(
                          step.status === 'completed' &&
                            'text-black/60 dark:text-white/60',
                          step.status === 'skipped' && 'line-through opacity-60',
                        )}
                      >
                        {step.title}
                      </span>
                      {step.specialist && (
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-black/5 dark:bg-white/10 text-black/55 dark:text-white/55">
                          {SPECIALIST_LABEL[step.specialist] || step.specialist}
                        </span>
                      )}
                    </div>
                    {step.note && (
                      <p className="text-[11px] text-black/50 dark:text-white/50 mt-0.5">
                        {step.note}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {isActive && (
            <form onSubmit={handleSteer} className="flex items-center gap-2 pt-2">
              <input
                value={steerText}
                onChange={(e) => setSteerText(e.target.value)}
                placeholder="Steer active research (e.g., focus on 2026 benchmarks)..."
                className="flex-1 rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-2.5 py-1.5 text-xs text-black dark:text-white placeholder:text-black/40 dark:placeholder:text-white/40 focus:outline-none focus:border-sky-500"
              />
              <button
                type="submit"
                disabled={submitting || !steerText.trim()}
                className="px-2.5 py-1.5 rounded-lg text-xs bg-sky-500/90 text-white disabled:opacity-40 hover:opacity-100 transition flex items-center gap-1"
              >
                <Send className="w-3 h-3" />
                Steer
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
