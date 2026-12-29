'use client';

import React, { useMemo, useState } from 'react';
import { getNavIconBody } from '@agent-fabric/core/icons';
import type { ChartBlockData } from '@/lib/types';

const PALETTE = [
  '#0ea5e9', // sky-500
  '#8b5cf6', // violet-500
  '#10b981', // emerald-500
  '#f59e0b', // amber-500
  '#ec4899', // pink-500
  '#6366f1', // indigo-500
];

function formatNum(val: number, unit?: string): string {
  const formatted =
    Math.abs(val) >= 1000
      ? val.toLocaleString(undefined, { maximumFractionDigits: 1 })
      : Number.isInteger(val)
        ? String(val)
        : val.toFixed(2).replace(/\.?0+$/, '');
  return unit ? `${formatted} ${unit}` : formatted;
}

export default function ChartBlock({ data }: { data: ChartBlockData }) {
  const [hovered, setHovered] = useState<{
    seriesName: string;
    label: string;
    value: number;
  } | null>(null);

  const series = useMemo(() => data.series || [], [data.series]);
  const categories = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const s of series) {
      for (const p of s.points || []) {
        if (!seen.has(p.label)) {
          seen.add(p.label);
          list.push(p.label);
        }
      }
    }
    return list;
  }, [series]);

  const maxVal = useMemo(() => {
    let m = 0;
    for (const s of series) {
      for (const p of s.points || []) {
        if (p.value > m) m = p.value;
      }
    }
    return m > 0 ? m * 1.12 : 1;
  }, [series]);

  if (series.length === 0 || categories.length === 0) return null;

  const chartType = data.chartType || 'bar';

  return (
    <div className="rounded-xl border border-light-200 dark:border-dark-200 bg-light-secondary/40 dark:bg-dark-secondary/40 overflow-hidden my-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-light-200 dark:border-dark-200">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              className="w-4 h-4 text-af-accent-500 shrink-0"
              dangerouslySetInnerHTML={{ __html: getNavIconBody('graph') }}
            />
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

        <div className="flex items-center gap-3 flex-wrap">
          {series.map((s, idx) => (
            <div key={s.name} className="flex items-center gap-1.5 text-xs text-af-dark-primary/75 dark:text-af-light-primary/75">
              <span
                className="w-2.5 h-2.5 rounded-sm shrink-0"
                style={{ backgroundColor: s.color || PALETTE[idx % PALETTE.length] }}
              />
              <span>{s.name}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="p-4 bg-light-primary dark:bg-dark-primary">
        {hovered && (
          <div className="mb-2 text-xs text-af-dark-primary/75 dark:text-af-light-primary/80 flex items-center gap-2">
            <span className="font-medium">{hovered.label}</span>
            <span className="opacity-60">·</span>
            <span>{hovered.seriesName}:</span>
            <span className="font-semibold text-af-accent-600 dark:text-af-accent-500">
              {formatNum(hovered.value, data.unit)}
            </span>
          </div>
        )}

        {chartType === 'horizontal_bar' ? (
          <div className="space-y-3">
            {categories.map((cat) => (
              <div key={cat} className="space-y-1">
                <div className="flex items-center justify-between text-xs text-af-dark-primary/80 dark:text-af-light-primary/80">
                  <span className="font-medium truncate pr-2">{cat}</span>
                </div>
                <div className="space-y-1">
                  {series.map((s, sIdx) => {
                    const pt = s.points.find((p) => p.label === cat);
                    if (!pt) return null;
                    const pct = Math.max(2, Math.min(100, (pt.value / maxVal) * 100));
                    const color = s.color || PALETTE[sIdx % PALETTE.length];
                    return (
                      <div
                        key={s.name}
                        onMouseEnter={() =>
                          setHovered({ seriesName: s.name, label: cat, value: pt.value })
                        }
                        onMouseLeave={() => setHovered(null)}
                        className="flex items-center gap-2"
                      >
                        <div className="flex-1 h-5 rounded bg-af-dark-primary/5 dark:bg-af-light-primary/10 overflow-hidden">
                          <div
                            className="h-full rounded transition-all duration-300"
                            style={{ width: `${pct}%`, backgroundColor: color }}
                          />
                        </div>
                        <span className="text-xs font-mono tabular-nums text-af-dark-primary/70 dark:text-af-light-primary/75 w-24 text-right shrink-0">
                          {formatNum(pt.value, data.unit)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : chartType === 'line' ? (
          <div className="w-full overflow-x-auto">
            {(() => {
              const width = Math.max(420, categories.length * 76);
              const height = 240;
              const padL = 52;
              const padR = 20;
              const padT = 18;
              const padB = 46;
              const plotW = width - padL - padR;
              const plotH = height - padT - padB;
              const xFor = (idx: number) =>
                categories.length === 1
                  ? padL + plotW / 2
                  : padL + (idx / (categories.length - 1)) * plotW;
              const yFor = (val: number) =>
                padT + plotH - (Math.max(0, val) / maxVal) * plotH;

              return (
                <svg
                  viewBox={`0 0 ${width} ${height}`}
                  className="w-full h-auto max-h-72 text-af-dark-primary/60 dark:text-af-light-primary/60"
                >
                  {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                    const y = padT + plotH * (1 - t);
                    const val = maxVal * t;
                    return (
                      <g key={t}>
                        <line
                          x1={padL}
                          x2={width - padR}
                          y1={y}
                          y2={y}
                          stroke="currentColor"
                          strokeOpacity={0.14}
                          strokeDasharray="3 3"
                        />
                        <text
                          x={padL - 8}
                          y={y + 3}
                          textAnchor="end"
                          fontSize="10"
                          fill="currentColor"
                        >
                          {formatNum(Math.round(val * 10) / 10)}
                        </text>
                      </g>
                    );
                  })}

                  {series.map((s, sIdx) => {
                    const color = s.color || PALETTE[sIdx % PALETTE.length];
                    const coords = categories
                      .map((cat, idx) => {
                        const pt = s.points.find((p) => p.label === cat);
                        return pt ? { x: xFor(idx), y: yFor(pt.value), cat, val: pt.value } : null;
                      })
                      .filter(Boolean) as { x: number; y: number; cat: string; val: number }[];
                    const d = coords
                      .map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x} ${c.y}`)
                      .join(' ');
                    return (
                      <g key={s.name}>
                        <path
                          d={d}
                          fill="none"
                          stroke={color}
                          strokeWidth={2.5}
                          strokeLinejoin="round"
                        />
                        {coords.map((c) => (
                          <circle
                            key={`${s.name}-${c.cat}`}
                            cx={c.x}
                            cy={c.y}
                            r={4.5}
                            fill={color}
                            className="cursor-pointer"
                            onMouseEnter={() =>
                              setHovered({ seriesName: s.name, label: c.cat, value: c.val })
                            }
                            onMouseLeave={() => setHovered(null)}
                          />
                        ))}
                      </g>
                    );
                  })}

                  {categories.map((cat, idx) => (
                    <text
                      key={cat}
                      x={xFor(idx)}
                      y={height - 14}
                      textAnchor="middle"
                      fontSize="10"
                      fill="currentColor"
                    >
                      {cat.length > 14 ? `${cat.slice(0, 13)}…` : cat}
                    </text>
                  ))}
                </svg>
              );
            })()}
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            {(() => {
              const groupW = Math.max(64, series.length * 26 + 24);
              const width = Math.max(420, categories.length * groupW + 72);
              const height = 250;
              const padL = 52;
              const padR = 20;
              const padT = 22;
              const padB = 48;
              const plotW = width - padL - padR;
              const plotH = height - padT - padB;
              const slotW = plotW / categories.length;
              const barW = Math.min(34, (slotW * 0.74) / series.length);

              return (
                <svg
                  viewBox={`0 0 ${width} ${height}`}
                  className="w-full h-auto max-h-72 text-af-dark-primary/60 dark:text-af-light-primary/60"
                >
                  {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                    const y = padT + plotH * (1 - t);
                    const val = maxVal * t;
                    return (
                      <g key={t}>
                        <line
                          x1={padL}
                          x2={width - padR}
                          y1={y}
                          y2={y}
                          stroke="currentColor"
                          strokeOpacity={0.14}
                          strokeDasharray="3 3"
                        />
                        <text
                          x={padL - 8}
                          y={y + 3}
                          textAnchor="end"
                          fontSize="10"
                          fill="currentColor"
                        >
                          {formatNum(Math.round(val * 10) / 10)}
                        </text>
                      </g>
                    );
                  })}

                  {categories.map((cat, cIdx) => {
                    const groupCenter = padL + cIdx * slotW + slotW / 2;
                    const totalBarsW = barW * series.length + (series.length - 1) * 4;
                    const startX = groupCenter - totalBarsW / 2;
                    return (
                      <g key={cat}>
                        {series.map((s, sIdx) => {
                          const pt = s.points.find((p) => p.label === cat);
                          if (!pt) return null;
                          const h = Math.max(2, (Math.max(0, pt.value) / maxVal) * plotH);
                          const x = startX + sIdx * (barW + 4);
                          const y = padT + plotH - h;
                          const color = s.color || PALETTE[sIdx % PALETTE.length];
                          return (
                            <g key={s.name}>
                              <rect
                                x={x}
                                y={y}
                                width={barW}
                                height={h}
                                rx={4}
                                fill={color}
                                className="cursor-pointer hover:opacity-85 transition"
                                onMouseEnter={() =>
                                  setHovered({ seriesName: s.name, label: cat, value: pt.value })
                                }
                                onMouseLeave={() => setHovered(null)}
                              />
                              <text
                                x={x + barW / 2}
                                y={y - 5}
                                textAnchor="middle"
                                fontSize="9.5"
                                fill="currentColor"
                              >
                                {formatNum(pt.value)}
                              </text>
                            </g>
                          );
                        })}
                        <text
                          x={groupCenter}
                          y={height - 16}
                          textAnchor="middle"
                          fontSize="10"
                          fill="currentColor"
                        >
                          {cat.length > 14 ? `${cat.slice(0, 13)}…` : cat}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              );
            })()}
          </div>
        )}

        {(data.xLabel || data.yLabel || data.unit) && (
          <div className="mt-2 flex items-center justify-between text-xs text-af-dark-primary/50 dark:text-af-light-primary/50">
            <span>{data.yLabel ? `Y: ${data.yLabel}` : ''}</span>
            <span>{data.xLabel ? `X: ${data.xLabel}` : ''}</span>
            <span>{data.unit ? `Unit: ${data.unit}` : ''}</span>
          </div>
        )}
      </div>
    </div>
  );
}
