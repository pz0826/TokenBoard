import React, { useEffect, useRef } from 'react';
import { echarts, type ECharts } from '../echarts';
import type { FlowMode, FlowResponse, Metric } from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { colorForKey, escHtml, fmtTokens, fmtUsd, OTHER_COLOR } from '../theme';

interface CostFlowSankeyProps {
  data: FlowResponse | null;
  metric: Metric;
  mode: FlowMode;
  dark: boolean;
  paletteVersion: number;
  onMode: (m: FlowMode) => void;
}

const NODE_COLORS: Record<string, string> = {
  Antigravity: '#2563eb',
  Codex: '#7c3aed',
  'DeepSeek Harness': '#10b981',
  'Cache Read': '#38bdf8',
  'Uncached Input': '#f97316',
  'Output & Thinking': '#9333ea',
  'Cache Write': '#eab308',
  'Other Models': OTHER_COLOR,
  'Other Projects': OTHER_COLOR,
};

function nodeColor(label: string, idx: number): string {
  if (NODE_COLORS[label]) return NODE_COLORS[label];
  return colorForKey(label, idx);
}

export const CostFlowSankey: React.FC<CostFlowSankeyProps> = ({ data, metric, mode, dark, paletteVersion, onMode }) => {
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
    if (!chart || chart.isDisposed() || !data) return;

    const textColor = dark ? '#e4e4e7' : '#18181b';
    const subColor = dark ? '#a1a1aa' : '#52525b';
    const edgeTextColor = dark ? 'rgba(244,244,245,0.82)' : 'rgba(24,24,27,0.78)';
    const tooltipBg = dark ? 'rgba(17,17,20,0.96)' : 'rgba(255,255,255,0.97)';
    const tooltipBorder = dark ? '#2e2e38' : '#e4e4e7';

    const labelById = new Map(data.nodes.map((n) => [n.id, n.label]));
    const total = data.total || 1;
    const fmtVal = (v: number) => (metric === 'cost' ? fmtUsd(v) : fmtTokens(v));

    // Compute exact value per node from links (max of incoming / outgoing) for inline labels
    const inSum = new Map<string, number>();
    const outSum = new Map<string, number>();
    for (const l of data.links) {
      outSum.set(l.source, (outSum.get(l.source) || 0) + l.value);
      inSum.set(l.target, (inSum.get(l.target) || 0) + l.value);
    }

    const nodes = data.nodes.map((n, idx) => {
      const val = Math.max(inSum.get(n.id) || 0, outSum.get(n.id) || 0);
      const pct = (val / total) * 100;
      const shortName = n.label.length > 20 ? n.label.slice(0, 19) + '…' : n.label;
      // Show 2-line rich label (Name + exact value/%) for nodes >= 3.5% height; compact single line for tiny nodes
      const labelText =
        pct >= 3.5
          ? `{name|${shortName}}\n{val|${fmtVal(val)} · ${pct.toFixed(1)}%}`
          : `{name|${shortName}} {val|${fmtVal(val)}}`;

      return {
        name: n.id,
        depth: n.column,
        itemStyle: {
          color: nodeColor(n.label, idx),
          borderWidth: 0,
          borderRadius: 3,
        },
        label: {
          position: n.column >= 3 ? ('left' as const) : ('right' as const),
          distance: 7,
          formatter: () => labelText,
          rich: {
            name: {
              color: textColor,
              fontSize: 11.5,
              fontWeight: n.column === 0 || n.column === 3 ? 600 : 500,
              lineHeight: 15,
            },
            val: {
              color: subColor,
              fontSize: 10.5,
              fontWeight: 500,
              lineHeight: 14,
            },
          },
        },
      };
    });

    chart.setOption(
      {
        animationDuration: 280,
        tooltip: {
          trigger: 'item',
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: textColor, fontSize: 12 },
          formatter: (params: unknown) => {
            const p = params as {
              dataType?: string;
              data?: { source?: string; target?: string; value?: number; name?: string };
              value?: number;
            };
            if (p.dataType === 'edge' && p.data) {
              const src = escHtml(labelById.get(p.data.source || '') || p.data.source);
              const tgt = escHtml(labelById.get(p.data.target || '') || p.data.target);
              const val = Number(p.data.value || 0);
              const pct = ((val / total) * 100).toFixed(1);
              return `
                <div style="font-weight:600;margin-bottom:4px">${src} <span style="color:${subColor}">→</span> ${tgt}</div>
                <div style="font-variant-numeric:tabular-nums">
                  <span style="font-weight:650">${fmtVal(val)}</span>
                  <span style="color:${subColor};margin-left:6px">(${pct}%)</span>
                </div>
              `;
            }
            const id = p.data?.name || '';
            const lbl = escHtml(labelById.get(id) || id);
            const val = Number(p.value || 0);
            const pct = ((val / total) * 100).toFixed(1);
            return `
              <div style="font-weight:600;margin-bottom:3px">${lbl}</div>
              <div style="font-variant-numeric:tabular-nums">
                <span style="font-weight:650">${fmtVal(val)}</span>
                <span style="color:${subColor};margin-left:6px">${pct}% of total</span>
              </div>
            `;
          },
        },
        series: [
          {
            type: 'sankey',
            left: 16,
            right: 16,
            top: 12,
            bottom: 16,
            nodeWidth: 12,
            nodeGap: 14,
            nodeAlign: 'justify',
            layoutIterations: 32,
            draggable: false,
            data: nodes,
            links: data.links,
            labelLayout: { hideOverlap: true },
            edgeLabel: {
              show: true,
              color: edgeTextColor,
              fontSize: 10.5,
              fontWeight: 500,
              formatter: (params: unknown) => {
                const p = params as { data?: { value?: number } };
                const val = Number(p.data?.value || 0);
                // Show static inline amount only on major ribbons (>= 10% of total) so crossing flows never collide
                if (val / total < 0.1) return '';
                return fmtVal(val);
              },
            },
            lineStyle: {
              color: 'gradient',
              curveness: 0.48,
              opacity: dark ? 0.34 : 0.32,
            },
            emphasis: {
              focus: 'adjacency',
              lineStyle: { opacity: dark ? 0.68 : 0.6 },
              edgeLabel: {
                show: true,
                color: textColor,
                fontSize: 11,
                fontWeight: 650,
                formatter: (params: unknown) => {
                  const p = params as { data?: { value?: number } };
                  const val = Number(p.data?.value || 0);
                  return val > 0 ? fmtVal(val) : '';
                },
              },
            },
          },
        ],
      },
      true
    );
  }, [data, metric, dark, paletteVersion]);

  const colHeaders =
    mode === 'project'
      ? ['Device', 'Tool', 'Model', 'Project']
      : ['Device', 'Tool', 'Model', metric === 'cost' ? 'Cost Component' : 'Token Component'];

  const hasData = Boolean(data && data.links.length > 0);

  return (
    <section id="sec-flow" className="card" style={{ marginBottom: 14 }}>
      <div className="card-header">
        <h2 className="card-title">{metric === 'cost' ? 'Cost Flow' : 'Token Flow'}</h2>

        <div className="seg">
          <HoverButton active={mode === 'breakdown'} onTrigger={() => onMode('breakdown')}>
            {metric === 'cost' ? 'Cost Mix' : 'Token Mix'}
          </HoverButton>
          <HoverButton active={mode === 'project'} onTrigger={() => onMode('project')}>
            By Project
          </HoverButton>
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          padding: '0 22px 2px',
          fontSize: 10.5,
          fontWeight: 600,
          textTransform: 'uppercase',
          letterSpacing: '0.05em',
          color: 'var(--text-3)',
        }}
      >
        <span>{colHeaders[0]}</span>
        <span style={{ textAlign: 'center' }}>{colHeaders[1]}</span>
        <span style={{ textAlign: 'center' }}>{colHeaders[2]}</span>
        <span style={{ textAlign: 'right' }}>{colHeaders[3]}</span>
      </div>

      <div ref={hostRef} style={{ width: '100%', height: 360, display: hasData ? 'block' : 'none' }} />
      {!hasData && (
        <div style={{ padding: '44px 20px', textAlign: 'center', color: 'var(--text-3)', fontSize: 12.5 }}>
          No flow data in selected period.
        </div>
      )}
    </section>
  );
};
