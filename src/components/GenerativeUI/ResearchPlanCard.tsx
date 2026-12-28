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
    cls: 'bg-af-status-warning/15 text-af-status-warning dark:text-af-status-warning border-af-status-warning/30',
  },
  awaiting_approval: {
    label: 'Awaiting Approval',
    cls: 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500 border-af-accent-500/30',
  },
  running: {
    label: 'Running',
    cls: 'bg-af-accent-500/15 text-af-accent-600 dark:text-af-accent-500 border-af-accent-500/30',
  },
  verifying: {
    label: 'Verifying',
    cls: 'bg-af-status-info/15 text-af-status-info dark:text-af-status-info border-af-status-info/30',
  },
  synthesizing: {
    label: 'Synthesizing',
    cls: 'bg-af-status-info/15 text-af-status-info dark:text-af-status-info border-af-status-info/30',
  },
  completed: {
    label: 'Completed',
    cls: 'bg-af-status-success/15 text-af-status-success dark:text-af-status-success border-af-status-success/30',
  },
  cancelled: {
    label: 'Cancelled',
    cls: 'bg-af-dark-primary/60/15 text-af-dark-primary/60 dark:text-af-light-300 border-af-dark-primary/60/30',
  },
  failed: {
    label: 'Failed',
    cls: 'bg-af-status-error/15 text-af-status-error dark:text-af-status-error border-af-status-error/30',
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
      return <CheckCircle2 className="w-4 h-4 text-af-status-success shrink-0" />;
    case 'running':
      return <Loader2 className="w-4 h-4 text-af-accent-500 animate-spin shrink-0" />;
    case 'failed':
      return <XCircle className="w-4 h-4 text-af-status-error shrink-0" />;
    case 'skipped':
      return <ShieldAlert className="w-4 h-4 text-af-light-300 shrink-0" />;
    default:
      return <Circle className="w-4 h-4 text-af-dark-primary/30 dark:text-af-light-primary/30 shrink-0" />;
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
        toast.error((json.message ?? json.error) || 'Failed to update research job');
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
          <Sparkles className="w-4 h-4 text-af-accent-500 shrink-0" />
          <span className="text-sm font-medium text-af-dark-primary dark:text-af-light-primary truncate">
            {data.title || 'Research Plan'}
          </span>
          <span className="text-xs uppercase tracking-wider px-1.5 py-0.5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10 text-af-dark-primary/60 dark:text-af-light-primary/60 shrink-0">
            {data.effort}
          </span>
          <span
            className={cn(
              'text-xs font-medium px-2 py-0.5 rounded-full border shrink-0',
              badge.cls,
            )}
          >
            {badge.label}
          </span>
          <span className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50 shrink-0">
            {completedCount}/{data.steps?.length || 0}
          </span>
          {expanded ? (
            <ChevronUp className="w-4 h-4 text-af-dark-primary/40 dark:text-af-light-primary/40 ml-auto shrink-0" />
          ) : (
            <ChevronDown className="w-4 h-4 text-af-dark-primary/40 dark:text-af-light-primary/40 ml-auto shrink-0" />
          )}
        </button>

        {isActive && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => sendControl({ action: 'cancel' })}
            title="Cancel research job"
            className="px-2 py-1 rounded-md text-xs border border-af-status-error/30 text-af-status-error dark:text-af-status-error hover:bg-af-status-error/10 transition flex items-center gap-1 shrink-0"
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
              <p className="text-xs text-af-dark-primary/70 dark:text-af-light-primary/70">
                Review or edit the research steps below, then approve to launch subagents.
              </p>
              {editableSteps.map((step, idx) => (
                <div key={step.id || idx} className="flex items-center gap-2">
                  <span className="text-xs font-mono text-af-dark-primary/40 dark:text-af-light-primary/40 w-5">
                    {idx + 1}.
                  </span>
                  <input
                    value={step.title}
                    onChange={(e) => {
                      const next = [...editableSteps];
                      next[idx] = { ...step, title: e.target.value };
                      setEditableSteps(next);
                    }}
                    className="flex-1 rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-2.5 py-1.5 text-xs text-af-dark-primary dark:text-af-light-primary focus:outline-none focus:border-af-accent-500"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setEditableSteps((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="p-1.5 text-af-dark-primary/40 hover:text-af-status-error transition"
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
                  className="text-xs text-af-accent-600 dark:text-af-accent-500 hover:underline flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add step
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => sendControl({ action: 'cancel' })}
                    className="px-3 py-1.5 rounded-lg text-xs border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleApprove}
                    className="px-3 py-1.5 rounded-lg text-xs bg-af-accent-500 text-af-light-primary font-medium hover:opacity-90 transition flex items-center gap-1.5"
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
                  className="flex items-start gap-2 text-xs text-af-dark-primary/80 dark:text-af-light-primary/80"
                >
                  <div className="mt-0.5">
                    <StepIcon status={step.status} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={cn(
                          step.status === 'completed' &&
                            'text-af-dark-primary/60 dark:text-af-light-primary/60',
                          step.status === 'skipped' && 'line-through opacity-60',
                        )}
                      >
                        {step.title}
                      </span>
                      {step.specialist && (
                        <span className="text-xs px-1.5 py-0.2 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10 text-af-dark-primary/55 dark:text-af-light-primary/55">
                          {SPECIALIST_LABEL[step.specialist] || step.specialist}
                        </span>
                      )}
                    </div>
                    {step.note && (
                      <p className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50 mt-0.5">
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
                className="flex-1 rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary px-2.5 py-1.5 text-xs text-af-dark-primary dark:text-af-light-primary placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus:outline-none focus:border-af-accent-500"
              />
              <button
                type="submit"
                disabled={submitting || !steerText.trim()}
                className="px-2.5 py-1.5 rounded-lg text-xs bg-af-accent-500/90 text-af-light-primary disabled:opacity-40 hover:opacity-100 transition flex items-center gap-1"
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
