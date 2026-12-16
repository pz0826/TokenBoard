import React, { useMemo, useState, useEffect, useRef } from 'react';
import { echarts, type ECharts } from '../echarts';
import type { HeatmapResponse, Metric } from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { escHtml, fmtInt, fmtTokens, fmtTokensCompact, fmtUsd, fmtUsdCompact } from '../theme';

interface ActivityHeatmapProps {
  data: HeatmapResponse | null;
  metric: Metric;
  dark: boolean;
}

type ViewMode = 'daily' | 'weekly' | 'cumulative';

function toIsoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

interface HoveredDay {
  date: string;
  val: number;
  tokens: number;
  cost: number;
  calls: number;
  col: number;
  row: number;
  color: string;
  rank: number | null;
  tipX: number;
  tipY: number;
  flipBelow: boolean;
}

type ColorStop = [number, [number, number, number]];

const DARK_RAMP: ColorStop[] = [
  [0.0, [23, 45, 78]],     // #172d4e deep twilight navy
  [0.3, [29, 78, 216]],    // #1d4ed8 rich cobalt
  [0.62, [59, 130, 246]],  // #3b82f6 vibrant blue
  [0.86, [125, 211, 252]], // #7dd3fc luminous sky
  [1.0, [224, 242, 254]],  // #e0f2fe crisp ice-white peak
];

const LIGHT_RAMP: ColorStop[] = [
  [0.0, [219, 234, 254]],  // #dbeafe soft sky tint
  [0.3, [147, 197, 253]],  // #93c5fd fresh periwinkle
  [0.62, [99, 102, 241]],  // #6366f1 crisp indigo
  [0.86, [67, 56, 202]],   // #4338ca deep royal indigo
  [1.0, [30, 27, 75]],     // #1e1b4b midnight peak
];

function interpolateRamp(t: number, dark: boolean): string {
  const stops = dark ? DARK_RAMP : LIGHT_RAMP;
  const clamped = Math.max(0, Math.min(1, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (clamped <= t1 || i === stops.length - 2) {
      const span = t1 - t0 || 1;
      const local = Math.max(0, Math.min(1, (clamped - t0) / span));
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * local);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * local);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * local);
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  const last = stops[stops.length - 1][1];
  return `rgb(${last[0]}, ${last[1]}, ${last[2]})`;
}

function rampCssGradient(dark: boolean): string {
  const stops = dark ? DARK_RAMP : LIGHT_RAMP;
  const parts = stops.map(([pos, [r, g, b]]) => `rgb(${r}, ${g}, ${b}) ${Math.round(pos * 100)}%`);
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

function fmtLongDate(iso: string): string {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3) return iso;
  const dt = new Date(parts[0], parts[1] - 1, parts[2]);
  const wds = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const mons = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${wds[dt.getDay()]}, ${mons[dt.getMonth()]} ${dt.getDate()}, ${dt.getFullYear()}`;
}

export const ActivityHeatmap: React.FC<ActivityHeatmapProps> = ({ data, metric, dark }) => {
  const [mode, setMode] = useState<ViewMode>('daily');
  const [hovered, setHovered] = useState<HoveredDay | null>(null);
  const gridWrapRef = useRef<HTMLDivElement | null>(null);
  const chartHostRef = useRef<HTMLDivElement | null>(null);
  const chartInstRef = useRef<ECharts | null>(null);

  const dayMap = useMemo(() => {
    const m = new Map<string, { tokens: number; cost: number; calls: number }>();
    for (const d of data?.days || []) {
      m.set(d.date, { tokens: d.tokens, cost: d.cost, calls: d.calls });
    }
    return m;
  }, [data]);

  const { weeks, monthLabels, maxDailyVal, rankPctByDate, rankOrderByDate, activeCount } = useMemo(() => {
    const end = data?.end ? new Date(data.end + 'T00:00:00') : new Date();
    const start = new Date(end);
    start.setDate(start.getDate() - 364);
    start.setDate(start.getDate() - start.getDay());

    const wks: Array<Array<{ date: string; val: number; tokens: number; cost: number; calls: number; inRange: boolean }>> = [];
    const mLabels: Array<{ col: number; label: string }> = [];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    let lastMonth = -1;
    let maxV = 0;
    const activeEntries: Array<{ date: string; val: number }> = [];

    const cur = new Date(start);
    let col = 0;
    while (cur <= end) {
      const week: Array<{ date: string; val: number; tokens: number; cost: number; calls: number; inRange: boolean }> = [];
      for (let row = 0; row < 7; row++) {
        const ds = toIsoDate(cur);
        const inRange = cur <= end;
        const entry = dayMap.get(ds);
        const tokens = entry?.tokens ?? 0;
        const cost = entry?.cost ?? 0;
        const calls = entry?.calls ?? 0;
        const val = metric === 'tokens' ? tokens : cost;
        if (inRange && val > 0) {
          if (val > maxV) maxV = val;
          activeEntries.push({ date: ds, val });
        }
        if (row === 0 && cur.getMonth() !== lastMonth && cur.getDate() <= 14) {
          mLabels.push({ col, label: months[cur.getMonth()] });
          lastMonth = cur.getMonth();
        }
        week.push({ date: ds, val, tokens, cost, calls, inRange });
        cur.setDate(cur.getDate() + 1);
      }
      wks.push(week);
      col++;
    }

    // Tie-aware relative rank percentile across all active days: 100% scale-invariant & stepless!
    activeEntries.sort((a, b) => a.val - b.val);
    const pctMap = new Map<string, number>();
    const orderMap = new Map<string, number>();
    const n = activeEntries.length;
    if (n === 1) {
      pctMap.set(activeEntries[0].date, 0.65);
      orderMap.set(activeEntries[0].date, 1);
    } else if (n > 1) {
      let i = 0;
      while (i < n) {
        let j = i;
        while (j + 1 < n && activeEntries[j + 1].val === activeEntries[i].val) {
          j++;
        }
        const avgRank = (i + j) / 2;
        const pct = avgRank / (n - 1);
        const descRank = n - j; // #1 is highest day
        for (let k = i; k <= j; k++) {
          pctMap.set(activeEntries[k].date, pct);
          orderMap.set(activeEntries[k].date, descRank);
        }
        i = j + 1;
      }
    }

    return {
      weeks: wks,
      monthLabels: mLabels,
      maxDailyVal: maxV,
      rankPctByDate: pctMap,
      rankOrderByDate: orderMap,
      activeCount: n,
    };
  }, [data, dayMap, metric]);

  useEffect(() => {
    setHovered(null);
  }, [metric, data, dark]);

  // Persistent single ECharts instance — NEVER recreated or disposed on Daily <-> Weekly <-> Cumulative switches!
  // This completely eliminates WebKit canvas lifecycle crashes during rapid repeated toggles.
  useEffect(() => {
    const el = chartHostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartInstRef.current = chart;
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
      chartInstRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartInstRef.current;
    const el = chartHostRef.current;
    if (mode === 'daily' || !chart || chart.isDisposed() || !data) return;

    const textColor = dark ? '#a1a1aa' : '#52525b';
    const gridColor = dark ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.06)';
    const tooltipBg = dark ? 'rgba(17,17,20,0.96)' : 'rgba(255,255,255,0.97)';
    const tooltipBorder = dark ? '#2e2e38' : '#e4e4e7';
    const tooltipText = dark ? '#f4f4f5' : '#09090b';

    if (mode === 'weekly') {
      const wkLabels: string[] = [];
      const wkVals: number[] = [];
      for (const wk of weeks) {
        const sum = wk.reduce((s, d) => s + (d.inRange ? d.val : 0), 0);
        if (wkLabels.length === 0 && sum === 0) continue;
        wkLabels.push(wk[0].date);
        wkVals.push(sum);
      }
      chart.setOption(
        {
          animationDuration: 180,
          grid: { top: 12, right: 16, bottom: 26, left: 64 },
          tooltip: {
            trigger: 'axis',
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            textStyle: { color: tooltipText, fontSize: 12 },
            formatter: (params: unknown) => {
              const p = (Array.isArray(params) ? params[0] : params) as { name?: string; value?: number };
              if (!p?.name) return '';
              return `<div><strong>Week of ${escHtml(p.name)}</strong><br/>${metric === 'tokens' ? fmtTokens(p.value || 0) : fmtUsd(p.value || 0)}</div>`;
            },
          },
          xAxis: { type: 'category', data: wkLabels, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: textColor, fontSize: 11 } },
          yAxis: {
            type: 'value',
            splitLine: { lineStyle: { color: gridColor, type: 'dashed' } },
            axisLabel: { color: textColor, fontSize: 11, formatter: (v: number) => (metric === 'tokens' ? fmtTokensCompact(v) : fmtUsdCompact(v)) },
          },
          series: [{ type: 'bar', data: wkVals, barMaxWidth: 20, itemStyle: { color: '#3b82f6', borderRadius: [3, 3, 0, 0] } }],
        },
        true
      );
    } else {
      let running = 0;
      const dates: string[] = [];
      const vals: number[] = [];
      for (const d of data.days) {
        running += metric === 'tokens' ? d.tokens : d.cost;
        dates.push(d.date);
        vals.push(running);
      }
      chart.setOption(
        {
          animationDuration: 180,
          grid: { top: 12, right: 16, bottom: 26, left: 64 },
          tooltip: {
            trigger: 'axis',
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            textStyle: { color: tooltipText, fontSize: 12 },
            formatter: (params: unknown) => {
              const p = (Array.isArray(params) ? params[0] : params) as { name?: string; value?: number };
              if (!p?.name) return '';
              return `<div><strong>Through ${escHtml(p.name)}</strong><br/>Cumulative: <strong>${metric === 'tokens' ? fmtTokens(p.value || 0) : fmtUsd(p.value || 0)}</strong></div>`;
            },
          },
          xAxis: { type: 'category', data: dates, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: textColor, fontSize: 11 } },
          yAxis: {
            type: 'value',
            splitLine: { lineStyle: { color: gridColor, type: 'dashed' } },
            axisLabel: { color: textColor, fontSize: 11, formatter: (v: number) => (metric === 'tokens' ? fmtTokensCompact(v) : fmtUsdCompact(v)) },
          },
          series: [
            {
              type: 'line',
              data: vals,
              showSymbol: false,
              smooth: true,
              lineStyle: { color: '#6366f1', width: 2 },
              areaStyle: {
                color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                  { offset: 0, color: 'rgba(99, 102, 241, 0.28)' },
                  { offset: 1, color: 'rgba(99, 102, 241, 0.01)' },
                ]),
              },
            },
          ],
        },
        true
      );
    }

    const rafId = window.requestAnimationFrame(() => {
      try {
        if (!chart.isDisposed() && el && el.clientWidth > 0 && el.clientHeight > 0) {
          chart.resize();
        }
      } catch {}
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [mode, data, weeks, metric, dark]);

  // Stepless rank-based color mapping across the continuous color ramp
  const cellColor = (date: string, val: number) => {
    if (val <= 0) return 'var(--heat-0)';
    const pct = rankPctByDate.get(date);
    if (pct === undefined) return 'var(--heat-0)';
    return interpolateRamp(pct, dark);
  };

  const handleCellEnter = (
    e: React.MouseEvent<HTMLDivElement>,
    d: { date: string; val: number; tokens: number; cost: number; calls: number; inRange: boolean },
    col: number,
    row: number
  ) => {
    if (!d.inRange) return;
    const wrap = gridWrapRef.current;
    if (!wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const cellRect = e.currentTarget.getBoundingClientRect();
    const rawX = cellRect.left - wrapRect.left + cellRect.width / 2;
    const rawY = cellRect.top - wrapRect.top;
    // Clamp tooltip horizontally inside grid bounds so edge columns never clip
    const clampedX = Math.max(104, Math.min(wrapRect.width - 104, rawX));
    const flipBelow = row <= 1 && rawY < 48;
    setHovered({
      date: d.date,
      val: d.val,
      tokens: d.tokens,
      cost: d.cost,
      calls: d.calls,
      col,
      row,
      color: cellColor(d.date, d.val),
      rank: rankOrderByDate.get(d.date) ?? null,
      tipX: clampedX,
      tipY: flipBelow ? rawY + cellRect.height : rawY,
      flipBelow,
    });
  };

  return (
    <section id="sec-activity" className="card" style={{ marginBottom: 14, overflow: 'visible' }}>
      <div className="card-header">
        <h2 className="card-title">Token Activity</h2>

        <div className="seg">
          {(['daily', 'weekly', 'cumulative'] as ViewMode[]).map((m) => (
            <HoverButton key={m} active={mode === m} onTrigger={() => setMode(m)}>
              {m === 'daily' ? 'Daily' : m === 'weekly' ? 'Weekly' : 'Cumulative'}
            </HoverButton>
          ))}
        </div>
      </div>

      {/* Daily Grid (kept mounted / CSS-toggled to avoid ECharts teardown/re-init churn) */}
      <div className="heatmap-stage" style={{ display: mode === 'daily' ? 'block' : 'none' }}>
        <div
          ref={gridWrapRef}
          className={`heatmap-grid-wrap${hovered ? ' is-hovering' : ''}`}
          onMouseLeave={() => setHovered(null)}
        >
          {/* Gliding frosted-glass popover card */}
          {hovered && (
            <div
              className={`heatmap-floating-tip tabular${hovered.flipBelow ? ' below' : ''}`}
              style={{ left: hovered.tipX, top: hovered.tipY }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 5 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-2)' }}>{fmtLongDate(hovered.date)}</span>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: 2.5,
                    background: hovered.color,
                    border: '1px solid rgba(255,255,255,0.2)',
                    flexShrink: 0,
                  }}
                />
              </div>

              {hovered.calls > 0 ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
                    <span style={{ fontSize: 15.5, fontWeight: 700, letterSpacing: '-0.02em' }}>
                      {metric === 'tokens' ? fmtTokens(hovered.tokens) : fmtUsd(hovered.cost)}
                    </span>
                    <span style={{ fontSize: 11.5, fontWeight: 550, color: 'var(--text-2)' }}>
                      {metric === 'tokens' ? fmtUsd(hovered.cost) : `${fmtTokens(hovered.tokens)} tok`}
                    </span>
                  </div>

                  <div style={{ marginTop: 6, height: 3.5, borderRadius: 999, background: 'var(--surface-2)', overflow: 'hidden' }}>
                    <div
                      style={{
                        height: '100%',
                        width: `${Math.max(4, Math.min(100, maxDailyVal > 0 ? (hovered.val / maxDailyVal) * 100 : 0))}%`,
                        background: 'linear-gradient(90deg, #3b82f6, #6366f1)',
                        borderRadius: 999,
                      }}
                    />
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 5, fontSize: 10.5, color: 'var(--text-3)' }}>
                    <span>{fmtInt(hovered.calls)} calls</span>
                    <span>
                      {hovered.rank !== null && activeCount > 0
                        ? `#${hovered.rank}/${activeCount} · ${maxDailyVal > 0 ? Math.round((hovered.val / maxDailyVal) * 100) : 0}% peak`
                        : maxDailyVal > 0
                          ? `${Math.round((hovered.val / maxDailyVal) * 100)}% of peak day`
                          : 'Active'}
                    </span>
                  </div>
                </>
              ) : (
                <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>No recorded activity</div>
              )}
            </div>
          )}

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))`,
              gap: 4,
              width: '100%',
              position: 'relative',
              zIndex: 1,
            }}
          >
            {weeks.map((wk, wi) => (
              <div key={wi} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {wk.map((d, ri) => {
                  const isActive = Boolean(hovered && d.inRange && wi === hovered.col && ri === hovered.row);
                  return (
                    <div
                      key={d.date}
                      className={isActive ? 'heat-cell is-active' : 'heat-cell'}
                      onMouseEnter={(e) => handleCellEnter(e, d, wi, ri)}
                      style={{
                        background: d.inRange ? cellColor(d.date, d.val) : 'transparent',
                        cursor: d.inRange ? 'pointer' : 'default',
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginTop: 8,
            gap: 12,
          }}
        >
          <div style={{ position: 'relative', flex: 1, height: 16 }}>
            {monthLabels.map((ml) => (
              <span
                key={`${ml.col}-${ml.label}`}
                style={{
                  position: 'absolute',
                  left: `${(ml.col / Math.max(1, weeks.length)) * 100}%`,
                  fontSize: 11,
                  color: 'var(--text-3)',
                }}
              >
                {ml.label}
              </span>
            ))}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--text-3)', flexShrink: 0 }}>
            <span>Less</span>
            <span
              title="No activity"
              style={{
                width: 10,
                height: 10,
                borderRadius: 2.5,
                background: 'var(--heat-0)',
                display: 'inline-block',
              }}
            />
            <span
              title="Relative rank intensity (lowest active day to peak day)"
              style={{
                width: 84,
                height: 10,
                borderRadius: 3,
                background: rampCssGradient(dark),
                display: 'inline-block',
              }}
            />
            <span>More</span>
          </div>
        </div>
      </div>

      {/* Persistent Weekly/Cumulative ECharts container */}
      <div
        ref={chartHostRef}
        style={{
          width: '100%',
          height: 180,
          padding: '0 6px 8px',
          display: mode === 'daily' ? 'none' : 'block',
        }}
      />
    </section>
  );
};
