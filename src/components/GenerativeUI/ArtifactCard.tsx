'use client';

import React, { useState } from 'react';
import { Button } from '@agent-fabric/core/ui';
import {
  BookMarked,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  FileText,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ArtifactBlockData } from '@/lib/types';

export default function ArtifactCard({ data }: { data: ArtifactBlockData }) {
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);
  const [savingKb, setSavingKb] = useState(false);

  const defaultExt =
    data.artifactType === 'json'
      ? 'json'
      : data.artifactType === 'code'
        ? data.language || 'txt'
        : 'md';
  const filename =
    data.filename ||
    `${(data.title || 'artifact')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40)}.${defaultExt}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(data.content);
      setCopied(true);
      toast.success('Copied artifact to clipboard');
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Clipboard copy failed');
    }
  };

  const handleDownload = () => {
    const blob = new Blob([data.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveToKb = async () => {
    setSavingKb(true);
    try {
      const colsRes = await fetch('/api/rag/collections');
      const colsJson = await colsRes.json().catch(() => ({}));
      const cols: { id: string; name: string }[] = colsJson.collections || [];
      if (cols.length === 0) {
        toast.error('Create a Research KB collection first under Research.');
        return;
      }
      const target = cols[0];
      const saveRes = await fetch(
        `/api/rag/collections/${encodeURIComponent(target.id)}/documents`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'note',
            title: data.title,
            content: data.content,
          }),
        },
      );
      if (!saveRes.ok) {
        const err = await saveRes.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to save artifact');
      }
      toast.success(`Saved "${data.title}" to Research KB (${target.name})`);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to save to Research KB');
    } finally {
      setSavingKb(false);
    }
  };

  const Icon =
    data.artifactType === 'code' || data.artifactType === 'json'
      ? FileCode2
      : FileText;

  return (
    <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 overflow-hidden my-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-light-200 dark:border-dark-200">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="min-w-0 flex-1 justify-start text-left"
        >
          <Icon className="w-4 h-4 text-af-status-success shrink-0" aria-hidden="true" />
          <span className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary truncate">
            {data.title}
          </span>
          <span className="text-xs uppercase tracking-wider px-1.5 py-0.5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10 text-af-dark-primary/55 dark:text-af-light-primary/55 shrink-0">
            {data.language || data.artifactType}
          </span>
          {expanded ? (
            <ChevronUp className="w-4 h-4 ml-auto shrink-0" aria-hidden="true" />
          ) : (
            <ChevronDown className="w-4 h-4 ml-auto shrink-0" aria-hidden="true" />
          )}
        </Button>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleCopy}
          >
            {copied ? (
              <Check className="w-3 h-3 text-af-status-success" aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
            Copy
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleDownload}
          >
            <Download className="w-3 h-3" aria-hidden="true" />
            Download
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            busy={savingKb}
            onClick={handleSaveToKb}
          >
            {!savingKb && <BookMarked className="w-3 h-3" aria-hidden="true" />}
            Save to KB
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="p-4 bg-light-primary dark:bg-dark-primary max-h-96 overflow-auto">
          <pre className="text-xs font-mono text-af-dark-primary/85 dark:text-af-light-primary/85 whitespace-pre-wrap break-words leading-relaxed">
            {data.content}
          </pre>
        </div>
      )}
    </div>
  );
}
