import React, { useEffect, useRef, useState } from 'react';
import { echarts, type BarSeriesOption, type ECharts } from '../echarts';
import type { DashboardResponse, GroupBy, Metric } from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { colorForKey, escHtml, fmtShortDate, fmtTokens, fmtTokensCompact, fmtUsd, fmtUsdCompact } from '../theme';

interface MainTrendChartProps {
  data: DashboardResponse['series'];
  rangeLabel: string;
  metric: Metric;
  groupBy: GroupBy;
  dark: boolean;
  paletteVersion: number;
  onGroupBy: (g: GroupBy) => void;
}

type ChartMode = 'absolute' | 'share';

export const MainTrendChart: React.FC<MainTrendChartProps> = ({
  data,
  rangeLabel,
  metric,
  groupBy,
  dark,
  paletteVersion,
  onGroupBy,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);
  const instRef = useRef<ECharts | null>(null);
  const [mode, setMode] = useState<ChartMode>('absolute');
  const [hidden, setHidden] = useState<Set<string>>(new Set());

  useEffect(() => {
    setHidden(new Set());
  }, [groupBy]);

  useEffect(() => {
    const el = chartRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    instRef.current = chart;
    const ro = new ResizeObserver(() => {
      try {
        if (!chart.isDisposed() && el.clientWidth > 0 && el.clientHeight > 0) {
          chart.resize();
        }
      } catch {}
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (!chart.isDisposed()) chart.dispose();
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = instRef.current;
    if (!chart || chart.isDisposed()) return;

    const visibleGroups = data.groups.filter((g) => !hidden.has(g.key));
    const xLabels = data.points.map((p) => p.bucket);

    // Precompute bucket totals & true topmost non-zero series per bucket
    // so every stacked bar segment has 100% identical pixel width and crisp top-cap rounding.
    const bucketTotals = data.points.map((pt) => {
      let sum = 0;
      for (const g of visibleGroups) {
        const cell = pt.values[g.key];
        if (!cell) continue;
        sum += metric === 'tokens' ? cell.tokens : cell.cost;
      }
      return sum;
    });

    const topSeriesByBucket = data.points.map((pt) => {
      let topIdx = -1;
      for (let gi = 0; gi < visibleGroups.length; gi++) {
        const cell = pt.values[visibleGroups[gi].key];
        const raw = cell ? (metric === 'tokens' ? cell.tokens : cell.cost) : 0;
        if (raw > 0) topIdx = gi;
      }
      return topIdx;
    });

    const series: BarSeriesOption[] = visibleGroups.map((g, idx) => {
      const color = colorForKey(g.key, idx);
      return {
        name: g.label,
        type: 'bar',
        stack: 'total',
        barMaxWidth: 26,
        emphasis: { focus: 'series' },
        itemStyle: {
          color,
          borderWidth: 0,
        },
        data: data.points.map((pt, bi) => {
          const cell = pt.values[g.key];
          const raw = cell ? (metric === 'tokens' ? cell.tokens : cell.cost) : 0;
          const val =
            mode === 'share'
              ? bucketTotals[bi] > 0
                ? +((raw / bucketTotals[bi]) * 100).toFixed(2)
                : 0
              : raw;
          if (idx === topSeriesByBucket[bi] && val > 0) {
            return { value: val, itemStyle: { borderRadius: [3, 3, 0, 0] } };
          }
          return val;
        }),
      };
    });

    const textColor = dark ? '#a1a1aa' : '#52525b';
    const gridColor = dark ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.06)';
    const tooltipBg = dark ? 'rgba(17,17,20,0.96)' : 'rgba(255,255,255,0.97)';
    const tooltipBorder = dark ? '#2e2e38' : '#e4e4e7';
    const tooltipText = dark ? '#f4f4f5' : '#09090b';

    chart.setOption(
      {
        animationDuration: 220,
        grid: { top: 14, right: 16, bottom: 28, left: 66 },
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow', shadowStyle: { color: dark ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.03)' } },
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: tooltipText, fontSize: 12 },
          formatter: (params: unknown) => {
            const items = (Array.isArray(params) ? params : []) as Array<{ dataIndex: number }>;
            if (items.length === 0) return '';
            const bi = items[0].dataIndex;
            const pt = data.points[bi];
            const tot = bucketTotals[bi];
            const bucketTitle = data.granularity === 'week' ? `Week of ${escHtml(pt.bucket)}` : escHtml(pt.bucket);
            const header = `<div style="font-weight:600;margin-bottom:6px;display:flex;justify-content:space-between;gap:18px;">
              <span>${bucketTitle}</span>
              <span style="font-variant-numeric:tabular-nums;">${metric === 'tokens' ? fmtTokens(tot) : fmtUsd(tot)}</span>
            </div>`;

            const rows = visibleGroups
              .map((g, gi) => {
                const cell = pt.values[g.key];
                const val = cell ? (metric === 'tokens' ? cell.tokens : cell.cost) : 0;
                return { label: g.label, color: colorForKey(g.key, gi), val };
              })
              .filter((r) => r.val > 0)
              .sort((a, b) => b.val - a.val)
              .map((r) => {
                const pct = tot > 0 ? ((r.val / tot) * 100).toFixed(1) : '0.0';
                const valStr = metric === 'tokens' ? fmtTokens(r.val) : fmtUsd(r.val);
                return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin:2px 0;font-variant-numeric:tabular-nums;">
                  <span style="display:inline-flex;align-items:center;gap:6px;">
                    <span style="width:8px;height:8px;border-radius:999px;background:${r.color};display:inline-block;"></span>
                    <span>${escHtml(r.label)}</span>
                  </span>
                  <span><strong>${valStr}</strong> <span style="opacity:0.65;font-size:11px;">${pct}%</span></span>
                </div>`;
              })
              .join('');

            return `<div style="min-width:210px;">${header}${rows || '<div style="opacity:0.6;">No activity</div>'}</div>`;
          },
        },
        xAxis: {
          type: 'category',
          data: xLabels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: textColor,
            fontSize: 11,
            formatter: (v: string) => fmtShortDate(v),
          },
        },
        yAxis: {
          type: 'value',
          max: mode === 'share' ? 100 : undefined,
          splitLine: { lineStyle: { color: gridColor, type: 'dashed' } },
          axisLabel: {
            color: textColor,
            fontSize: 11,
            formatter: (v: number) =>
              mode === 'share' ? `${v}%` : metric === 'tokens' ? fmtTokensCompact(v) : fmtUsdCompact(v),
          },
        },
        series,
      },
      true
    );
  }, [data, metric, mode, hidden, dark, paletteVersion]);

  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < data.groups.length - 1) next.add(key);
      return next;
    });
  };

  return (
    <section id="sec-trend" className="card" style={{ marginBottom: 14 }}>
      <div className="card-header">
        <h2 className="card-title">
          {metric === 'cost' ? 'API Spend' : 'Token Volume'} Over Time
          {mode === 'share' ? ' (Market Share %)' : ''}
        </h2>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="seg">
            {(['model', 'tool', 'device', 'project'] as GroupBy[]).map((g) => (
              <HoverButton key={g} active={groupBy === g} onTrigger={() => onGroupBy(g)}>
                {g === 'model' ? 'By Model' : g === 'tool' ? 'By Tool' : g === 'device' ? 'By Device' : 'By Project'}
              </HoverButton>
            ))}
          </div>

          <div className="seg">
            <HoverButton active={mode === 'absolute'} onTrigger={() => setMode('absolute')}>
              Volume
            </HoverButton>
            <HoverButton active={mode === 'share'} onTrigger={() => setMode('share')}>
              100% Share
            </HoverButton>
          </div>
        </div>
      </div>

      {/* Interactive legend chips (click to isolate/hide series) */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 7,
          padding: '0 18px 6px',
        }}
      >
        {data.groups.map((g, idx) => {
          const isHidden = hidden.has(g.key);
          const color = colorForKey(g.key, idx);
          return (
            <button
              key={g.key}
              type="button"
              onClick={() => toggleSeries(g.key)}
              style={{
                appearance: 'none',
                border: '1px solid var(--border)',
                background: isHidden ? 'transparent' : 'var(--surface-2)',
                color: isHidden ? 'var(--text-3)' : 'var(--text)',
                opacity: isHidden ? 0.5 : 1,
                borderRadius: 999,
                padding: '3px 10px',
                fontSize: 11.5,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
                textDecoration: isHidden ? 'line-through' : 'none',
              }}
            >
              <span className="color-dot" style={{ background: color }} />
              <span>{g.label}</span>
            </button>
          );
        })}
      </div>

      <div ref={chartRef} style={{ width: '100%', height: 295, padding: '0 6px 8px' }} />
    </section>
  );
};
