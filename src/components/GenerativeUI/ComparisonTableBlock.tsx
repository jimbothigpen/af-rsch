'use client';

import React, { useMemo, useState } from 'react';
import { ArrowUpDown, Check, Copy, Search, Table2 } from 'lucide-react';
import { toast } from 'sonner';
import type { ComparisonTableBlockData } from '@/lib/types';
import { cn } from '@/lib/utils';

function extractSortNumber(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/\[\d+\]/g, '').replace(/[$,%\s,]/g, '');
  const match = cleaned.match(/^-?\d+(?:\.\d+)?/);
  return match ? Number.parseFloat(match[0]) : null;
}

function formatCellValue(val: string | number | boolean | null | undefined): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  return String(val);
}

export default function ComparisonTableBlock({
  data,
}: {
  data: ComparisonTableBlockData;
}) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [filter, setFilter] = useState('');
  const [copiedMode, setCopiedMode] = useState<'csv' | 'md' | null>(null);

  const columns = useMemo(() => data.columns || [], [data.columns]);
  const rows = useMemo(() => data.rows || [], [data.rows]);

  const filteredAndSortedRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? rows.filter((row) =>
          columns.some((col) =>
            formatCellValue(row[col.key]).toLowerCase().includes(q),
          ),
        )
      : rows.slice();

    if (!sortKey) return filtered;

    return filtered.sort((a, b) => {
      const va = a[sortKey];
      const vb = b[sortKey];
      const na = extractSortNumber(va);
      const nb = extractSortNumber(vb);
      let cmp = 0;
      if (na !== null && nb !== null) {
        cmp = na - nb;
      } else {
        cmp = formatCellValue(va).localeCompare(formatCellValue(vb), undefined, {
          numeric: true,
          sensitivity: 'base',
        });
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [rows, columns, filter, sortKey, sortDir]);

  const toggleSort = (key: string) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const handleCopy = async (mode: 'csv' | 'md') => {
    let text = '';
    if (mode === 'csv') {
      const esc = (s: string) =>
        /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      const header = columns.map((c) => esc(c.label)).join(',');
      const body = filteredAndSortedRows
        .map((r) => columns.map((c) => esc(formatCellValue(r[c.key]))).join(','))
        .join('\n');
      text = `${header}\n${body}`;
    } else {
      const header = `| ${columns.map((c) => c.label).join(' | ')} |`;
      const sep = `| ${columns
        .map((c) => (c.align === 'right' ? '---:' : c.align === 'center' ? ':---:' : '---'))
        .join(' | ')} |`;
      const body = filteredAndSortedRows
        .map(
          (r) =>
            `| ${columns
              .map((c) => formatCellValue(r[c.key]).replace(/\|/g, '\\|'))
              .join(' | ')} |`,
        )
        .join('\n');
      text = `${header}\n${sep}\n${body}`;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMode(mode);
      toast.success(`Copied ${mode.toUpperCase()} to clipboard`);
      setTimeout(() => setCopiedMode(null), 1500);
    } catch {
      toast.error('Clipboard copy failed');
    }
  };

  if (columns.length === 0 || rows.length === 0) return null;

  return (
    <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 overflow-hidden my-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-light-200 dark:border-dark-200">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Table2 className="w-4 h-4 text-af-accent-500 shrink-0" />
            <h4 className="text-sm font-semibold text-af-dark-primary dark:text-af-light-primary truncate">
              {data.title}
            </h4>
          </div>
          {data.subtitle && (
            <p className="text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 mt-0.5">
              {data.subtitle}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {rows.length >= 4 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-af-dark-primary/40 dark:text-af-light-primary/40 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter rows..."
                className="pl-7 pr-2.5 py-1 rounded-lg border border-light-200 dark:border-dark-200 bg-light-primary dark:bg-dark-primary text-xs text-af-dark-primary dark:text-af-light-primary placeholder:text-af-dark-primary/40 dark:placeholder:text-af-light-primary/40 focus:outline-none focus:border-af-accent-500 w-36"
              />
            </div>
          )}
          <button
            type="button"
            onClick={() => handleCopy('md')}
            className="px-2 py-1 rounded-md text-xs border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center gap-1"
          >
            {copiedMode === 'md' ? (
              <Check className="w-3 h-3 text-af-status-success" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            MD
          </button>
          <button
            type="button"
            onClick={() => handleCopy('csv')}
            className="px-2 py-1 rounded-md text-xs border border-light-200 dark:border-dark-200 text-af-dark-primary/70 dark:text-af-light-primary/70 hover:bg-light-200 dark:hover:bg-dark-200 transition flex items-center gap-1"
          >
            {copiedMode === 'csv' ? (
              <Check className="w-3 h-3 text-af-status-success" />
            ) : (
              <Copy className="w-3 h-3" />
            )}
            CSV
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs text-left border-collapse">
          <thead>
            <tr className="bg-light-secondary dark:bg-dark-secondary border-b border-light-200 dark:border-dark-200">
              {columns.map((col) => (
                <th
                  key={col.key}
                  onClick={() => toggleSort(col.key)}
                  className={cn(
                    'px-3.5 py-2.5 font-semibold text-af-dark-primary/80 dark:text-af-light-primary/80 cursor-pointer select-none whitespace-nowrap hover:text-af-accent-600 dark:hover:text-af-accent-500 transition',
                    col.align === 'right' && 'text-right',
                    col.align === 'center' && 'text-center',
                    data.highlightColumn === col.key &&
                      'bg-af-accent-500/10 text-af-accent-600 dark:text-af-accent-500',
                  )}
                >
                  <span className="inline-flex items-center gap-1">
                    {col.label}
                    <ArrowUpDown
                      className={cn(
                        'w-3 h-3 opacity-40',
                        sortKey === col.key && 'opacity-100 text-af-accent-500',
                      )}
                    />
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-light-200/70 dark:divide-dark-200/70 bg-light-primary dark:bg-dark-primary">
            {filteredAndSortedRows.map((row, rowIdx) => (
              <tr
                key={rowIdx}
                className="hover:bg-light-secondary/50 dark:hover:bg-dark-secondary/50 transition"
              >
                {columns.map((col, colIdx) => (
                  <td
                    key={col.key}
                    className={cn(
                      'px-3.5 py-2.5 text-af-dark-primary/80 dark:text-af-light-primary/80 align-top',
                      colIdx === 0 && 'font-medium text-af-dark-primary dark:text-af-light-primary',
                      col.align === 'right' && 'text-right tabular-nums',
                      col.align === 'center' && 'text-center',
                      data.highlightColumn === col.key && 'bg-af-accent-500/5 font-medium',
                    )}
                  >
                    {formatCellValue(row[col.key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {data.footnote && (
        <div className="px-4 py-2 text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 border-t border-light-200/70 dark:border-dark-200/70">
          {data.footnote}
        </div>
      )}
    </div>
  );
}
