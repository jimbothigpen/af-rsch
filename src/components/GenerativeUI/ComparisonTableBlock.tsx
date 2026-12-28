'use client';

import React, { useMemo, useState } from 'react';
import {
  Button,
  DataTable,
  Input,
  type DataTableColumn,
  type DataTableSort,
} from '@agent-fabric/core/ui';
import { Check, Copy, Search, Table2 } from 'lucide-react';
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
  const [sort, setSort] = useState<DataTableSort | undefined>(undefined);
  const [filter, setFilter] = useState('');
  const [copiedMode, setCopiedMode] = useState<'csv' | 'md' | null>(null);

  const columns = useMemo(() => data.columns || [], [data.columns]);
  const rows = useMemo(() => data.rows || [], [data.rows]);

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q
      ? rows.filter((row) =>
          columns.some((col) =>
            formatCellValue(row[col.key]).toLowerCase().includes(q),
          ),
        )
      : rows.slice();
  }, [rows, columns, filter]);

  const filteredAndSortedRows = useMemo(() => {
    if (!sort) return filteredRows;

    return filteredRows.slice().sort((a, b) => {
      const va = a[sort.key];
      const vb = b[sort.key];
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
      return sort.direction === 'asc' ? cmp : -cmp;
    });
  }, [filteredRows, sort]);

  const tableColumns: DataTableColumn<
    Record<string, string | number | boolean | null | undefined>
  >[] = useMemo(
    () =>
      columns.map((col, colIdx) => ({
        key: col.key,
        header: col.label,
        sortable: true,
        accessor: (row) => {
          const raw = row[col.key];
          const num = extractSortNumber(raw);
          return num !== null ? num : formatCellValue(raw);
        },
        render: (row) => formatCellValue(row[col.key]),
        className: cn(
          colIdx === 0 && 'font-medium',
          col.align === 'right' && 'text-right tabular-nums',
          col.align === 'center' && 'text-center',
          data.highlightColumn === col.key && 'bg-af-accent-500/5 font-medium',
        ),
      })),
    [columns, data.highlightColumn],
  );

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
              <Search
                className="w-3.5 h-3.5 text-af-dark-primary/40 dark:text-af-light-primary/40 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none z-10"
                aria-hidden="true"
              />
              <Input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter rows..."
                aria-label="Filter rows"
                className="pl-7 py-1 text-xs w-40"
              />
            </div>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label={copiedMode === 'md' ? 'Copied Markdown' : 'Copy Markdown'}
            onClick={() => handleCopy('md')}
          >
            {copiedMode === 'md' ? (
              <Check className="w-3 h-3 text-af-status-success" aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
            MD
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            aria-label={copiedMode === 'csv' ? 'Copied CSV' : 'Copy CSV'}
            onClick={() => handleCopy('csv')}
          >
            {copiedMode === 'csv' ? (
              <Check className="w-3 h-3 text-af-status-success" aria-hidden="true" />
            ) : (
              <Copy className="w-3 h-3" aria-hidden="true" />
            )}
            CSV
          </Button>
        </div>
      </div>

      <DataTable
        columns={tableColumns}
        rows={filteredRows}
        sort={sort}
        onSortChange={setSort}
        emptyMessage="No matching rows."
        className="rounded-none border-0"
      />

      {data.footnote && (
        <div className="px-4 py-2 text-xs text-af-dark-primary/55 dark:text-af-light-primary/55 border-t border-light-200/70 dark:border-dark-200/70">
          {data.footnote}
        </div>
      )}
    </div>
  );
}
