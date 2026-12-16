import React from 'react';
import type { DashboardResponse } from '../api';
import { fmtUsd, fmtTokens, fmtInt } from '../theme';

interface KpiStripProps {
  kpi: DashboardResponse['kpi'];
}

function DeltaBadge({ pct }: { pct: number | null }) {
  if (pct === null || !Number.isFinite(pct)) return null;
  const up = pct > 0;
  const clamped = Math.abs(pct) > 999 ? '>999%' : `${up ? '+' : ''}${pct.toFixed(1)}%`;
  return <span className={`badge-delta tabular ${up ? 'up' : 'down'}`}>{clamped}</span>;
}

export const KpiStrip: React.FC<KpiStripProps> = ({ kpi }) => {
  return (
    <section className="kpi-grid">
      <div className="card kpi-card">
        <div className="kpi-label">
          <span>API Equivalent</span>
          <DeltaBadge pct={kpi.deltaCostPct} />
        </div>
        <div className="kpi-value tabular">{fmtUsd(kpi.costUsd)}</div>
        <div className="kpi-sub tabular">
          {kpi.unpricedCalls > 0
            ? `${fmtInt(kpi.unpricedCalls)} unpriced calls excluded`
            : `Avg ${fmtUsd(kpi.dailyAvgCost)} / active day`}
        </div>
      </div>

      <div className="card kpi-card">
        <div className="kpi-label">
          <span>Total Tokens</span>
          <DeltaBadge pct={kpi.deltaTokensPct} />
        </div>
        <div className="kpi-value tabular">{fmtTokens(kpi.totalTokens)}</div>
        <div
          className="kpi-sub tabular"
          title={`Uncached in: ${fmtInt(kpi.inputUncached)} | Cache read: ${fmtInt(kpi.cacheRead)} | Cache write: ${fmtInt(kpi.cacheWrite)} | Visible out: ${fmtInt(kpi.outputVisible)} | Thinking: ${fmtInt(kpi.reasoning)}`}
        >
          in {fmtTokens(kpi.totalInput)} ({fmtTokens(kpi.cacheRead)} cached) / out {fmtTokens(kpi.totalOutput)}
        </div>
      </div>

      <div className="card kpi-card">
        <div className="kpi-label">
          <span>Cache Efficiency</span>
        </div>
        <div className="kpi-value tabular">{kpi.cacheHitPct.toFixed(1)}%</div>
        <div className="kpi-sub tabular">
          Saved {fmtUsd(kpi.cacheSavedUsd)} · write {fmtTokens(kpi.cacheWrite)}
        </div>
      </div>

      <div className="card kpi-card">
        <div className="kpi-label">
          <span>Calls & Sessions</span>
        </div>
        <div className="kpi-value tabular">{fmtInt(kpi.calls)}</div>
        <div className="kpi-sub tabular">
          {fmtInt(kpi.sessions)} sessions · {fmtInt(kpi.activeDays)} active days
        </div>
      </div>

      <div className="card kpi-card">
        <div className="kpi-label">
          <span>Daily Burn Rate</span>
        </div>
        <div className="kpi-value tabular">{fmtUsd(kpi.dailyAvgCost)}</div>
        <div className="kpi-sub tabular">
          {fmtTokens(kpi.dailyAvgTokens)} tok/day · ~{fmtUsd(kpi.dailyAvgCost * 7)}/wk
        </div>
      </div>
    </section>
  );
};
