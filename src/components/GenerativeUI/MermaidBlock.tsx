'use client';

import React, { useEffect, useId, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  GitBranch,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useTheme } from '@agent-fabric/core/ui';
import { toast } from 'sonner';
import type { DiagramBlockData } from '@/lib/types';

export default function MermaidBlock({ data }: { data: DiagramBlockData }) {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const { resolved: resolvedTheme } = useTheme();
  const [svg, setSvg] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    const renderDiagram = async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: resolvedTheme === 'dark' ? 'dark' : 'default',
          flowchart: { htmlLabels: false },
        });
        const renderId = `af_mermaid_${reactId}_${Date.now()}`;
        const out = await mermaid.render(renderId, data.code);
        if (active) {
          setSvg(out.svg);
          setRenderError(null);
        }
      } catch (err: any) {
        if (active) {
          setSvg(null);
          setRenderError(
            err instanceof Error ? err.message : 'Diagram could not be rendered',
          );
        }
      }
    };
    void renderDiagram();
    return () => {
      active = false;
    };
  }, [data.code, resolvedTheme, reactId]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(data.code);
      setCopied(true);
      toast.success('Copied Mermaid source');
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Clipboard copy failed');
    }
  };

  const handleDownloadSvg = () => {
    if (!svg) return;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug = (data.title || 'diagram')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40);
    a.download = `${slug || 'diagram'}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 overflow-hidden my-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-light-200 dark:border-dark-200">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-af-status-info shrink-0" />
            <h4 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary truncate">
              {data.title}
            </h4>
            {data.diagramType && (
              <span className="text-xs uppercase tracking-wider px-1.5 py-0.5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10 text-af-dark-primary/55 dark:text-af-light-primary/55">
                {data.diagramType}
              </span>
            )}
          </div>
          {data.subtitle && (
            <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 mt-0.5">
              {data.subtitle}
            </p>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {!showSource && svg && (
            <>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                title="Zoom out"
                className="p-1.5 rounded-md border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setZoom(1)}
                title="Reset zoom"
                className="px-1.5 py-1 rounded-md text-xs font-mono text-af-dark-primary/60 dark:text-af-light-primary/60 hover:bg-light-200 dark:hover:bg-dark-200 transition"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
                title="Zoom in"
                className="p-1.5 rounded-md border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleDownloadSvg}
                title="Download SVG"
                className="p-1.5 rounded-md border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition"
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            title="Toggle Mermaid source"
            className="px-2 py-1 rounded-md text-xs border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center gap-1"
          >
            <Code2 className="w-3 h-3" />
            {showSource ? 'Diagram' : 'Source'}
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="px-2 py-1 rounded-md text-xs border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center gap-1"
          >
            {copied ? (
              <Check className="w-3 h-3 text-af-status-success" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            Copy
          </button>
        </div>
      </div>

      <div className="p-4 bg-light-primary dark:bg-dark-primary overflow-auto">
        {showSource || renderError ? (
          <div className="space-y-2">
            {renderError && !showSource && (
              <p className="text-xs text-af-status-warning dark:text-af-status-warning">
                Mermaid render fallback: {renderError}
              </p>
            )}
            <pre className="text-xs font-mono text-af-dark-primary/80 dark:text-af-light-primary/80 whitespace-pre-wrap p-3 rounded-lg bg-light-secondary dark:bg-dark-secondary overflow-x-auto">
              {data.code}
            </pre>
          </div>
        ) : svg ? (
          <div
            className="flex justify-center transition-transform origin-top"
            style={{ transform: `scale(${zoom})` }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        ) : (
          <div className="text-xs text-af-dark-primary/50 dark:text-af-light-primary/50 py-6 text-center">
            Rendering diagram...
          </div>
        )}
      </div>
    </div>
  );
}
