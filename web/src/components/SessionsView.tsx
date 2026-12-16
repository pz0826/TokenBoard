import React, { useEffect, useRef, useState } from 'react';
import { echarts, type ECharts } from '../echarts';
import { ArrowLeft, Search, ChevronRight, Layers, Clock } from 'lucide-react';
import {
  fetchSessionDetail,
  fetchSessions,
  type Metric,
  type Period,
  type SessionDetailResponse,
  type SessionListItem,
  type SessionSort,
} from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { colorForKey, escHtml, fmtInt, fmtTokens, fmtTokensCompact, fmtUsd, fmtUsdCompact } from '../theme';

interface SessionsViewProps {
  period: Period;
  from: string;
  to: string;
  device: string;
  tool: string;
  metric: Metric;
  dark: boolean;
  syncNonce: number;
  selectedSessionId: string | null;
  backLabel?: string;
  onSelectSession: (id: string | null) => void;
}

function fmtDuration(ms: number): string {
  if (!ms || ms < 1000) return '<1s';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 24) return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
  const days = Math.floor(hr / 24);
  const remHr = hr % 24;
  return remHr > 0 ? `${days}d ${remHr}h` : `${days}d`;
}

function fmtDateTime(ts: number): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

function fmtTimeSec(ts: number): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}:${ss}`;
}

const SessionTurnChart: React.FC<{
  detail: SessionDetailResponse;
  dark: boolean;
  mode: 'context' | 'spend';
  onMode: (m: 'context' | 'spend') => void;
}> = ({ detail, dark, mode, onMode }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<ECharts | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const ro = new ResizeObserver(() => {
      try {
        if (!chart.isDisposed() && el.clientWidth > 0 && el.clientHeight > 0) chart.resize();
      } catch {}
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (!chart.isDisposed()) chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const textColor = dark ? '#e4e4e7' : '#18181b';
    const axisColor = dark ? '#71717a' : '#71717a';
    const gridColor = dark ? 'rgba(255,255,255,0.06)' : 'rgba(9,9,11,0.06)';
    const tooltipBg = dark ? 'rgba(17,17,20,0.96)' : 'rgba(255,255,255,0.97)';
    const tooltipBorder = dark ? '#2e2e38' : '#e4e4e7';

    const turns = detail.calls;
    const xLabels = turns.map((c) => `#${c.turn}`);

    const tooltipFormatter = (params: unknown) => {
      const list = Array.isArray(params) ? params : [params];
      const idx = (list[0] as { dataIndex?: number })?.dataIndex ?? 0;
      const c = turns[idx];
      if (!c) return '';
      return `
        <div style="min-width:210px">
          <div style="display:flex;justify-content:space-between;gap:12px;font-weight:650;margin-bottom:5px">
            <span>Turn #${c.turn} · ${escHtml(c.model)}</span>
            <span style="color:${axisColor};font-weight:400">${fmtTimeSec(c.tsMs)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;font-variant-numeric:tabular-nums;margin:2px 0">
            <span style="color:${axisColor}">Context window</span>
            <span style="font-weight:600">${fmtTokens(c.contextTokens)} (${c.cacheHitPct.toFixed(1)}% cached)</span>
          </div>
          <div style="display:flex;justify-content:space-between;font-variant-numeric:tabular-nums;margin:2px 0">
            <span style="color:${axisColor}">Uncached in / Cache read</span>
            <span>${fmtTokens(c.inputUncached)} / ${fmtTokens(c.cacheRead)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;font-variant-numeric:tabular-nums;margin:2px 0">
            <span style="color:${axisColor}">Output / Thinking</span>
            <span>${fmtTokens(c.outputVisible)} / ${fmtTokens(c.reasoning)}</span>
          </div>
          <div style="border-top:1px solid ${tooltipBorder};margin:6px 0 4px;padding-top:4px;display:flex;justify-content:space-between;font-variant-numeric:tabular-nums">
            <span style="color:${axisColor}">Turn / Cumulative Cost</span>
            <span style="font-weight:650">${fmtUsd(c.costUsd)} · ${fmtUsd(c.cumulativeCostUsd)}</span>
          </div>
          <div style="font-size:10.5px;color:${axisColor};margin-top:3px">${escHtml(c.rateSummary)}</div>
        </div>
      `;
    };

    if (mode === 'context') {
      chart.setOption(
        {
          animationDuration: 260,
          grid: { left: 54, right: 56, top: 34, bottom: 28 },
          tooltip: {
            trigger: 'axis',
            axisPointer: { type: 'shadow' },
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            borderWidth: 1,
            textStyle: { color: textColor, fontSize: 12 },
            formatter: tooltipFormatter,
          },
          xAxis: {
            type: 'category',
            data: xLabels,
            axisLine: { lineStyle: { color: gridColor } },
            axisTick: { show: false },
            axisLabel: { color: axisColor, fontSize: 11 },
          },
          yAxis: [
            {
              type: 'value',
              name: 'Tokens',
              nameTextStyle: { color: axisColor, fontSize: 10.5 },
              splitLine: { lineStyle: { color: gridColor } },
              axisLabel: { color: axisColor, fontSize: 11, formatter: (v: number) => fmtTokensCompact(v) },
            },
            {
              type: 'value',
              name: 'Cum $',
              nameTextStyle: { color: axisColor, fontSize: 10.5 },
              splitLine: { show: false },
              axisLabel: { color: axisColor, fontSize: 11, formatter: (v: number) => fmtUsdCompact(v) },
            },
          ],
          series: [
            {
              name: 'Cache Read',
              type: 'bar',
              stack: 'tok',
              barMaxWidth: 22,
              itemStyle: { color: '#38bdf8' },
              data: turns.map((c) => c.cacheRead),
            },
            {
              name: 'Uncached Input',
              type: 'bar',
              stack: 'tok',
              barMaxWidth: 22,
              itemStyle: { color: '#f97316' },
              data: turns.map((c) => c.inputUncached),
            },
            {
              name: 'Output & Thinking',
              type: 'bar',
              stack: 'tok',
              barMaxWidth: 22,
              itemStyle: { color: '#a855f7', borderRadius: [2, 2, 0, 0] },
              data: turns.map((c) => c.outputVisible + c.reasoning),
            },
            {
              name: 'Cumulative Spend',
              type: 'line',
              yAxisIndex: 1,
              smooth: 0.2,
              showSymbol: turns.length <= 40,
              symbolSize: 5,
              lineStyle: { color: '#6366f1', width: 2 },
              itemStyle: { color: '#6366f1' },
              data: turns.map((c) => +c.cumulativeCostUsd.toFixed(4)),
            },
          ],
        },
        true
      );
    } else {
      chart.setOption(
        {
          animationDuration: 260,
          grid: { left: 54, right: 56, top: 34, bottom: 28 },
          tooltip: {
            trigger: 'axis',
            axisPointer: { type: 'shadow' },
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            borderWidth: 1,
            textStyle: { color: textColor, fontSize: 12 },
            formatter: tooltipFormatter,
          },
          xAxis: {
            type: 'category',
            data: xLabels,
            axisLine: { lineStyle: { color: gridColor } },
            axisTick: { show: false },
            axisLabel: { color: axisColor, fontSize: 11 },
          },
          yAxis: [
            {
              type: 'value',
              name: 'Turn $',
              nameTextStyle: { color: axisColor, fontSize: 10.5 },
              splitLine: { lineStyle: { color: gridColor } },
              axisLabel: { color: axisColor, fontSize: 11, formatter: (v: number) => fmtUsd(v) },
            },
            {
              type: 'value',
              name: 'Cum $',
              nameTextStyle: { color: axisColor, fontSize: 10.5 },
              splitLine: { show: false },
              axisLabel: { color: axisColor, fontSize: 11, formatter: (v: number) => fmtUsdCompact(v) },
            },
          ],
          series: [
            {
              name: 'Turn Cost',
              type: 'bar',
              barMaxWidth: 22,
              itemStyle: { color: '#3b82f6', borderRadius: [3, 3, 0, 0] },
              data: turns.map((c) => +c.costUsd.toFixed(4)),
            },
            {
              name: 'Cumulative Spend',
              type: 'line',
              yAxisIndex: 1,
              smooth: 0.2,
              showSymbol: turns.length <= 40,
              symbolSize: 5,
              lineStyle: { color: '#f97316', width: 2 },
              itemStyle: { color: '#f97316' },
              data: turns.map((c) => +c.cumulativeCostUsd.toFixed(4)),
            },
          ],
        },
        true
      );
    }
  }, [detail, dark, mode]);

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-header">
        <h2 className="card-title">Turn-by-Turn Context & Cost Trajectory</h2>
        <div className="seg">
          <HoverButton active={mode === 'context'} onTrigger={() => onMode('context')}>
            Context & Spend
          </HoverButton>
          <HoverButton active={mode === 'spend'} onTrigger={() => onMode('spend')}>
            Spend / Turn
          </HoverButton>
        </div>
      </div>

      {mode === 'context' && (
        <div style={{ padding: '0 18px 4px', display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--text-2)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span className="color-dot" style={{ background: '#38bdf8' }} /> Cache Read
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span className="color-dot" style={{ background: '#f97316' }} /> Uncached Input
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span className="color-dot" style={{ background: '#a855f7' }} /> Output & Thinking
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span className="color-dot" style={{ background: '#6366f1' }} /> Cumulative Spend
          </span>
        </div>
      )}

      <div ref={hostRef} style={{ width: '100%', height: 290 }} />
    </div>
  );
};

const SESSIONS_PAGE_SIZE = 80;

export const SessionsView: React.FC<SessionsViewProps> = ({
  period,
  from,
  to,
  device,
  tool,
  metric,
  dark,
  syncNonce,
  selectedSessionId,
  backLabel = 'Back to Sessions',
  onSelectSession,
}) => {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SessionSort>(metric === 'tokens' ? 'tokens' : 'cost');
  const [list, setList] = useState<SessionListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const listReqSeqRef = useRef(0);

  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [chartMode, setChartMode] = useState<'context' | 'spend'>('context');
  const [visibleTurns, setVisibleTurns] = useState(150);

  useEffect(() => {
    if (selectedSessionId) return;
    let cancelled = false;
    const reqSeq = ++listReqSeqRef.current;
    const timer = setTimeout(() => {
      setLoadingList(true);
      setLoadingMore(false);
      fetchSessions({
        period,
        from,
        to,
        device,
        tool,
        q: query.trim() || undefined,
        sort,
        limit: SESSIONS_PAGE_SIZE,
        offset: 0,
      })
        .then((res) => {
          if (cancelled || reqSeq !== listReqSeqRef.current) return;
          setList(res.sessions);
          setTotal(res.total);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled && reqSeq === listReqSeqRef.current) setLoadingList(false);
        });
    }, query ? 180 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [period, from, to, device, tool, query, sort, selectedSessionId, syncNonce]);

  const handleLoadMore = async (batchSize = SESSIONS_PAGE_SIZE) => {
    if (loadingMore || list.length >= total) return;
    const reqSeq = listReqSeqRef.current;
    setLoadingMore(true);
    try {
      const res = await fetchSessions({
        period,
        from,
        to,
        device,
        tool,
        q: query.trim() || undefined,
        sort,
        limit: Math.min(200, batchSize),
        offset: list.length,
      });
      if (reqSeq !== listReqSeqRef.current) return;
      setList((prev) => {
        const seen = new Set(prev.map((x) => x.sessionId));
        const next = [...prev];
        for (const item of res.sessions) {
          if (!seen.has(item.sessionId)) {
            seen.add(item.sessionId);
            next.push(item);
          }
        }
        return next;
      });
      setTotal(res.total);
    } catch {
      // Ignore transient load-more failure
    } finally {
      if (reqSeq === listReqSeqRef.current) setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!selectedSessionId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setVisibleTurns(150);
    fetchSessionDetail(selectedSessionId)
      .then((res) => {
        if (!cancelled) setDetail(res);
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId, syncNonce]);

  if (selectedSessionId) {
    if (loadingDetail || !detail) {
      return (
        <div className="card" style={{ padding: 44, textAlign: 'center', color: 'var(--text-3)' }}>
          {loadingDetail ? 'Loading session turns…' : 'Session not found.'}
        </div>
      );
    }

    const s = detail.session;
    const avgCostPerTurn = s.calls > 0 ? s.costUsd / s.calls : 0;

    return (
      <div>
        {/* Session Header */}
        <div className="card" style={{ padding: '14px 18px', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
            <button className="ctrl-btn" onClick={() => onSelectSession(null)}>
              <ArrowLeft size={13} />
              <span>{backLabel}</span>
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-3)' }} className="tabular">
              <Clock size={13} />
              <span>
                {fmtDateTime(s.firstTs)} → {fmtDateTime(s.lastTs)} ({fmtDuration(s.durationMs)})
              </span>
            </div>
          </div>

          <h1 style={{ margin: '0 0 8px', fontSize: 17, fontWeight: 650, letterSpacing: '-0.02em', lineHeight: 1.35 }}>
            {s.title}
          </h1>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="pill">{s.device}</span>
            <span className="pill">{s.toolLabel}</span>
            <span className="pill">{s.project}</span>
            {detail.modelMix.map((m, i) => (
              <span key={m.model} className="pill tabular" style={{ gap: 5 }}>
                <span className="color-dot" style={{ background: colorForKey(m.model.toLowerCase().replace(/\s+/g, '-'), i), width: 7, height: 7 }} />
                {m.model} · {m.calls}× · {fmtUsd(m.costUsd)}
              </span>
            ))}
          </div>
        </div>

        {/* Session KPIs */}
        <section className="kpi-grid">
          <div className="card kpi-card">
            <div className="kpi-label"><span>API Equivalent</span></div>
            <div className="kpi-value tabular">{fmtUsd(s.costUsd)}</div>
            <div className="kpi-sub tabular">Avg {fmtUsd(avgCostPerTurn)} / turn</div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-label"><span>Total Tokens</span></div>
            <div className="kpi-value tabular">{fmtTokens(s.totalTokens)}</div>
            <div className="kpi-sub tabular">
              in {fmtTokens(s.totalInput)} ({fmtTokens(s.cacheRead)} cached) / out {fmtTokens(s.totalOutput)}
            </div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-label"><span>Peak Context</span></div>
            <div className="kpi-value tabular">{fmtTokens(s.peakContext)}</div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-label"><span>Cache Efficiency</span></div>
            <div className="kpi-value tabular">{s.cacheHitPct.toFixed(1)}%</div>
            <div className="kpi-sub tabular">Saved {fmtUsd(s.cacheSavedUsd)}</div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-label"><span>Turns & Duration</span></div>
            <div className="kpi-value tabular">{fmtInt(s.calls)}</div>
            <div className="kpi-sub tabular">
              {fmtDuration(s.durationMs)} · think {fmtTokens(s.reasoning)}
            </div>
          </div>
        </section>

        {/* Turn-by-turn chart */}
        <SessionTurnChart detail={detail} dark={dark} mode={chartMode} onMode={setChartMode} />

        {/* Turn-by-turn table */}
        <section className="card" style={{ overflow: 'hidden' }}>
          <div className="card-header">
            <h2 className="card-title">All Turns ({fmtInt(detail.calls.length)})</h2>
          </div>
          <div style={{ overflowX: 'auto', maxHeight: 520, overflowY: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 48 }}>#</th>
                  <th>Time</th>
                  <th>Model</th>
                  <th className="num">Context</th>
                  <th className="num">Uncached In</th>
                  <th className="num">Cache Read</th>
                  <th className="num">Output (Think)</th>
                  <th className="num">Cache %</th>
                  <th className="num">Turn Cost</th>
                  <th className="num">Cumulative</th>
                </tr>
              </thead>
              <tbody>
                {detail.calls.slice(0, visibleTurns).map((c) => (
                  <tr key={c.id} title={c.rateSummary}>
                    <td className="tabular" style={{ color: 'var(--text-3)' }}>#{c.turn}</td>
                    <td className="tabular" style={{ whiteSpace: 'nowrap', color: 'var(--text-2)', fontSize: 12 }}>
                      {fmtTimeSec(c.tsMs)}
                    </td>
                    <td style={{ whiteSpace: 'nowrap', fontWeight: 550 }}>{c.model}</td>
                    <td className="num tabular" style={{ fontWeight: 600 }}>{fmtTokens(c.contextTokens)}</td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>{fmtTokens(c.inputUncached)}</td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>{fmtTokens(c.cacheRead)}</td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>
                      {fmtTokens(c.outputVisible + c.reasoning)}
                      {c.reasoning > 0 && (
                        <span style={{ color: 'var(--text-3)', fontSize: 10.5, marginLeft: 4 }}>
                          ({fmtTokens(c.reasoning)})
                        </span>
                      )}
                    </td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>{c.cacheHitPct.toFixed(1)}%</td>
                    <td className="num tabular" style={{ fontWeight: 600 }}>{fmtUsd(c.costUsd)}</td>
                    <td className="num tabular" style={{ color: 'var(--text-3)' }}>{fmtUsd(c.cumulativeCostUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {detail.calls.length > visibleTurns && (
              <div style={{ padding: '12px 16px', display: 'flex', justifyContent: 'center', gap: 8, borderTop: '1px solid var(--border-subtle)' }}>
                <button className="ctrl-btn" onClick={() => setVisibleTurns((v) => v + 250)}>
                  Show 250 more ({fmtInt(detail.calls.length - visibleTurns)} remaining)
                </button>
                <button className="ctrl-btn" onClick={() => setVisibleTurns(detail.calls.length)}>
                  Show all {fmtInt(detail.calls.length)}
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    );
  }

  // Sessions Directory List
  return (
    <section className="card" style={{ overflow: 'hidden' }}>
      <div className="card-header">
        <h2 className="card-title">
          Sessions ({fmtInt(total)})
        </h2>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="search-box">
            <Search size={13} color="var(--text-3)" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title, project, model…"
              aria-label="Search sessions"
            />
          </div>

          <div className="seg">
            {(
              [
                ['cost', 'Cost'],
                ['tokens', 'Tokens'],
                ['recent', 'Recent'],
                ['context', 'Peak Ctx'],
                ['calls', 'Turns'],
              ] as Array<[SessionSort, string]>
            ).map(([k, label]) => (
              <HoverButton key={k} active={sort === k} onTrigger={() => setSort(k)}>
                {label}
              </HoverButton>
            ))}
          </div>
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>Session</th>
              <th>Model</th>
              <th className="num">Turns</th>
              <th className="num">Peak Ctx</th>
              <th className="num">Total Tokens</th>
              <th className="num">Cache</th>
              <th className="num">API Cost</th>
              <th className="num">Last Active</th>
              <th style={{ width: 26 }} />
            </tr>
          </thead>
          <tbody>
            {loadingList && list.length === 0 ? (
              <tr>
                <td colSpan={9} style={{ textAlign: 'center', padding: 36, color: 'var(--text-3)' }}>
                  Loading sessions…
                </td>
              </tr>
            ) : list.length === 0 ? (
              <tr>
                <td colSpan={9} style={{ textAlign: 'center', padding: 36, color: 'var(--text-3)' }}>
                  No sessions matched your filter.
                </td>
              </tr>
            ) : (
              list.map((s) => (
                <tr
                  key={s.sessionId}
                  onClick={() => onSelectSession(s.sessionId)}
                  style={{ cursor: 'pointer' }}
                >
                  <td style={{ maxWidth: 380 }}>
                    <div
                      style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      title={s.title}
                    >
                      {s.title}
                    </div>
                    <div style={{ display: 'flex', gap: 5, marginTop: 4, alignItems: 'center', flexWrap: 'wrap', fontSize: 10.5, color: 'var(--text-3)' }}>
                      <span className="pill" style={{ fontSize: 10 }}>{s.device}</span>
                      <span className="pill" style={{ fontSize: 10 }}>{s.toolLabel}</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <Layers size={10} /> {s.project}
                      </span>
                    </div>
                  </td>
                  <td style={{ whiteSpace: 'nowrap', fontSize: 12, color: 'var(--text-2)' }}>
                    {s.primaryModel}
                    {s.models.length > 1 && (
                      <span className="pill" style={{ marginLeft: 5, fontSize: 10 }}>+{s.models.length - 1}</span>
                    )}
                  </td>
                  <td className="num tabular" style={{ color: 'var(--text-2)' }}>{fmtInt(s.calls)}</td>
                  <td className="num tabular" style={{ color: 'var(--text-2)' }}>{fmtTokens(s.peakContext)}</td>
                  <td className="num tabular" style={{ fontWeight: sort === 'tokens' ? 650 : 400 }}>
                    {fmtTokens(s.totalTokens)}
                  </td>
                  <td className="num tabular" style={{ color: 'var(--text-2)' }}>{s.cacheHitPct.toFixed(1)}%</td>
                  <td className="num tabular" style={{ fontWeight: sort === 'cost' ? 650 : 500 }}>
                    {fmtUsd(s.costUsd)}
                  </td>
                  <td className="num tabular" style={{ color: 'var(--text-3)', whiteSpace: 'nowrap', fontSize: 11.5 }}>
                    <div>{fmtDateTime(s.lastTs)}</div>
                    <div style={{ fontSize: 10.5 }}>{fmtDuration(s.durationMs)}</div>
                  </td>
                  <td style={{ color: 'var(--text-3)', paddingLeft: 4 }}>
                    <ChevronRight size={14} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {list.length < total && (
          <div
            style={{
              padding: '12px 18px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              borderTop: '1px solid var(--border-subtle)',
              fontSize: 12,
              color: 'var(--text-3)',
            }}
          >
            <span className="tabular">
              Showing {fmtInt(list.length)} of {fmtInt(total)} sessions
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="ctrl-btn"
                disabled={loadingMore}
                onClick={() => void handleLoadMore(SESSIONS_PAGE_SIZE)}
              >
                {loadingMore
                  ? 'Loading…'
                  : `Load ${Math.min(SESSIONS_PAGE_SIZE, total - list.length)} more (${fmtInt(total - list.length)} left)`}
              </button>
              {total - list.length > SESSIONS_PAGE_SIZE && total - list.length <= 200 && (
                <button
                  type="button"
                  className="ctrl-btn"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore(total - list.length)}
                >
                  Load remaining {fmtInt(total - list.length)}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
