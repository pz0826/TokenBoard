import React, { useMemo, useState } from 'react';
import type { Metric, ModelRow } from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { colorForKey, fmtInt, fmtTokens, fmtUsd } from '../theme';

interface ModelRankingsProps {
  models: ModelRow[];
  metric: Metric;
  dark: boolean;
  onInspectModel: (model: string) => void;
}

interface ParsedRate {
  inRate?: string;
  cacheRate?: string;
  outRate?: string;
  tag?: string;
  raw?: string;
}

type PriceStop = [number, [number, number, number]];

const DARK_PRICE_RAMP: PriceStop[] = [
  [0.0, [156, 160, 170]],  // neutral gray (ultra-cheap)
  [0.30, [184, 186, 196]], // cool silver-gray (cheap)
  [0.50, [250, 204, 21]],  // warm yellow (economy-mid)
  [0.67, [251, 146, 60]],  // vibrant orange (mid-tier)
  [0.84, [248, 113, 113]], // crisp red (high-tier)
  [1.0, [192, 132, 252]],  // royal purple (flagship / fast 2x)
];

const LIGHT_PRICE_RAMP: PriceStop[] = [
  [0.0, [113, 113, 122]],  // slate gray
  [0.30, [82, 82, 91]],    // charcoal gray
  [0.50, [180, 130, 8]],   // deep golden yellow
  [0.67, [234, 88, 12]],   // rich orange
  [0.84, [220, 38, 38]],   // crimson red
  [1.0, [147, 51, 234]],   // royal purple
];

const PRICE_LOG_MIN = Math.log(0.5);
const PRICE_LOG_MAX = Math.log(36);

function parseUsdNum(rateStr?: string): number {
  if (!rateStr) return 0;
  const n = Number(rateStr.replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function priceScaleColor(inRate?: string, outRate?: string, dark = true): string {
  const inN = parseUsdNum(inRate);
  const outN = parseUsdNum(outRate);
  const eff = inN > 0 && outN > 0 ? Math.sqrt(inN * outN) : Math.max(inN, outN);
  const t = eff > 0 ? Math.max(0, Math.min(1, (Math.log(eff) - PRICE_LOG_MIN) / (PRICE_LOG_MAX - PRICE_LOG_MIN))) : 0;
  const stops = dark ? DARK_PRICE_RAMP : LIGHT_PRICE_RAMP;
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (t <= t1 || i === stops.length - 2) {
      const span = t1 - t0 || 1;
      const local = Math.max(0, Math.min(1, (t - t0) / span));
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * local);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * local);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * local);
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  const last = stops[stops.length - 1][1];
  return `rgb(${last[0]}, ${last[1]}, ${last[2]})`;
}

interface RateColumn {
  key: string;
  label: string;
  isStandard: boolean;
  color: string;
  inRate?: string;
  cacheRate?: string;
  outRate?: string;
  raw?: string;
  isPrimary: boolean;
  sharePct: number | null;
  weightVal: number;
}

function compactRateNum(rateStr?: string): string | undefined {
  if (!rateStr) return undefined;
  return rateStr.replace(/\/M$/i, '').replace(/(\.\d{2})0$/, '$1');
}

function parseRateSummary(summary: string): ParsedRate {
  if (!summary || summary === 'unpriced') return { raw: summary || 'unpriced' };
  const parts = summary.split('·').map((s) => s.trim()).filter(Boolean);
  const res: ParsedRate = {};
  const extras: string[] = [];
  for (const p of parts) {
    if (/\bin$/i.test(p)) {
      res.inRate = p.replace(/\s+in$/i, '');
    } else if (/\bcache$/i.test(p)) {
      res.cacheRate = p.replace(/\s+cache$/i, '');
    } else if (/\bout(\s*\([^)]+\))?$/i.test(p)) {
      const m = p.match(/^(.+?)\s+out(?:\s*(\([^)]+\)))?$/i);
      if (m) {
        res.outRate = m[1];
        if (m[2]) extras.push(m[2].replace(/[()]/g, ''));
      } else {
        res.outRate = p.replace(/\s+out$/i, '');
      }
    } else {
      extras.push(p);
    }
  }
  if (!res.inRate && !res.cacheRate && !res.outRate) return { raw: summary };
  if (extras.length > 0) res.tag = extras.join(' · ');
  return res;
}

function fmtTierSharePct(pct: number | null): string | null {
  if (pct === null || !Number.isFinite(pct)) return null;
  if (pct > 0 && pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

function formatTierLabel(tag?: string): { label: string; isStandard: boolean } {
  if (!tag) return { label: 'Std', isStandard: true };
  const lower = tag.toLowerCase();
  const hasFast = lower.includes('fast');
  const hasUltra = lower.includes('ultrafast');
  const hasFlex = lower.includes('flex');
  const ctxMatch = tag.match(/>\d+k/i);
  const ctxPart = ctxMatch ? ctxMatch[0] : '';

  if (hasUltra) {
    const mult = tag.match(/ultrafast\s+([\d.]+x)/i)?.[1] || '';
    const label = ctxPart ? `${mult || 'Ultra'} ${ctxPart}` : mult ? `Ultra ${mult}` : 'Ultra';
    return { label, isStandard: false };
  }
  if (hasFast) {
    const mult = tag.match(/fast\s+([\d.]+x)/i)?.[1] || '';
    const label = ctxPart ? `${mult || 'Fast'} ${ctxPart}` : mult ? `Fast ${mult}` : 'Fast';
    return { label, isStandard: false };
  }
  if (hasFlex) {
    const label = ['Flex', ctxPart].filter(Boolean).join(' ');
    return { label, isStandard: false };
  }
  if (ctxPart) {
    return { label: ctxPart, isStandard: false };
  }
  return { label: tag, isStandard: false };
}

interface TierWeightInput {
  rateSummary: string;
  weightVal: number;
}

function buildRateColumns(tierInputs: TierWeightInput[], primarySummary: string, dark: boolean): RateColumn[] {
  const byKey = new Map<string, number>();
  for (const item of tierInputs) {
    if (!item.rateSummary) continue;
    byKey.set(item.rateSummary, (byKey.get(item.rateSummary) || 0) + Math.max(0, item.weightVal));
  }
  const allEntries = Array.from(byKey.entries());
  const pricedEntries = allEntries.filter(([s]) => s !== 'unpriced');
  const entries =
    pricedEntries.length > 0
      ? pricedEntries
      : allEntries.length > 0
        ? allEntries
        : [[primarySummary || 'unpriced', 1] as [string, number]];

  const totalWeight = entries.reduce((sum, [, w]) => sum + w, 0);
  // Sort descending by usage weight so the primary tier is ALWAYS leftmost (column 1)!
  entries.sort((a, b) => b[1] - a[1]);

  return entries.map(([summary, weightVal], idx) => {
    const parsed = parseRateSummary(summary);
    const meta = formatTierLabel(parsed.tag);
    const sharePct = entries.length > 1 && totalWeight > 0 ? (weightVal / totalWeight) * 100 : null;
    const inRate = compactRateNum(parsed.inRate);
    const cacheRate = compactRateNum(parsed.cacheRate);
    const outRate = compactRateNum(parsed.outRate);
    return {
      key: `${summary}::${idx}`,
      label: meta.label,
      isStandard: meta.isStandard,
      color: priceScaleColor(inRate, outRate, dark),
      inRate,
      cacheRate,
      outRate,
      raw: parsed.raw,
      isPrimary: idx === 0,
      sharePct,
      weightVal,
    };
  });
}

interface DisplayRow {
  rowKey: string;
  model: string;
  displayName: string;
  vendor: string;
  tierBadge?: string;
  rateColumns: RateColumn[];
  showColumnHeaders: boolean;
  tierTooltip: string;
  inputUncached: number;
  cacheRead: number;
  outputVisible: number;
  reasoning: number;
  totalOutput: number;
  totalTokens: number;
  cacheHitPct: number;
  calls: number;
  costUsd: number;
  share: number;
  delta: number | null;
}

export const ModelRankings: React.FC<ModelRankingsProps> = ({ models, metric, dark, onInspectModel }) => {
  const [splitTiers, setSplitTiers] = useState(false);

  const hasMultiTier = useMemo(
    () => models.some((m) => (m.rateTiers && m.rateTiers.length > 1) || (m.rateVariants && m.rateVariants > 1)),
    [models]
  );

  const rows: DisplayRow[] = useMemo(() => {
    if (!splitTiers) {
      return models.map((m) => {
        const tierList = m.rateTiers && m.rateTiers.length > 0 ? m.rateTiers : null;
        const tierInputs: TierWeightInput[] = tierList
          ? tierList.map((t) => ({
              rateSummary: t.rateSummary,
              weightVal: metric === 'tokens' ? t.totalTokens : t.costUsd > 0 ? t.costUsd : t.totalTokens,
            }))
          : [{ rateSummary: m.rateSummary, weightVal: 1 }];
        const rateColumns = buildRateColumns(tierInputs, m.rateSummary, dark);
        const showColumnHeaders =
          rateColumns.length > 1 || (rateColumns.length === 1 && !rateColumns[0].isStandard && !rateColumns[0].raw);

        const tierLines = (tierList || []).map((t) => {
          const parsed = parseRateSummary(t.rateSummary);
          const label = parsed.tag || 'Standard';
          return `${label}: ${fmtUsd(t.costUsd)} · ${fmtTokens(t.totalTokens)} tok · ${fmtInt(t.calls)} calls (${t.rateSummary})`;
        });
        const tierTooltip =
          tierLines.length > 1
            ? `Billed separately per tier (leftmost highlighted column = primary tier by ${metric === 'cost' ? 'spend' : 'tokens'}):\n${tierLines.join('\n')}\n\nClick to inspect LiteLLM pricing`
            : 'Click to inspect full LiteLLM pricing & tier rules';

        return {
          rowKey: m.model,
          model: m.model,
          displayName: m.displayName,
          vendor: m.vendor,
          rateColumns,
          showColumnHeaders,
          tierTooltip,
          inputUncached: m.inputUncached,
          cacheRead: m.cacheRead,
          outputVisible: m.outputVisible,
          reasoning: m.reasoning,
          totalOutput: m.totalOutput,
          totalTokens: m.totalTokens,
          cacheHitPct: m.cacheHitPct,
          calls: m.calls,
          costUsd: m.costUsd,
          share: metric === 'tokens' ? m.shareTokensPct : m.shareCostPct,
          delta: metric === 'tokens' ? m.deltaTokensPct : m.deltaCostPct,
        };
      });
    }

    // Split Tiers mode: expand each (model, rate tier) into its own independent row
    const expanded: DisplayRow[] = [];
    for (const m of models) {
      const tiers = m.rateTiers && m.rateTiers.length > 0 ? m.rateTiers : null;
      if (!tiers) {
        const rateColumns = buildRateColumns([{ rateSummary: m.rateSummary, weightVal: 1 }], m.rateSummary, dark);
        expanded.push({
          rowKey: m.model,
          model: m.model,
          displayName: m.displayName,
          vendor: m.vendor,
          rateColumns,
          showColumnHeaders: false,
          tierTooltip: 'Click to inspect full LiteLLM pricing & tier rules',
          inputUncached: m.inputUncached,
          cacheRead: m.cacheRead,
          outputVisible: m.outputVisible,
          reasoning: m.reasoning,
          totalOutput: m.totalOutput,
          totalTokens: m.totalTokens,
          cacheHitPct: m.cacheHitPct,
          calls: m.calls,
          costUsd: m.costUsd,
          share: metric === 'tokens' ? m.shareTokensPct : m.shareCostPct,
          delta: metric === 'tokens' ? m.deltaTokensPct : m.deltaCostPct,
        });
        continue;
      }
      for (const t of tiers) {
        const parsed = parseRateSummary(t.rateSummary);
        const badge = tiers.length > 1 ? parsed.tag || 'Standard' : parsed.tag;
        const rateColumns = buildRateColumns([{ rateSummary: t.rateSummary, weightVal: 1 }], t.rateSummary, dark);
        expanded.push({
          rowKey: `${m.model}::${t.rateSummary}`,
          model: m.model,
          displayName: m.displayName,
          vendor: m.vendor,
          tierBadge: badge,
          rateColumns,
          showColumnHeaders: false,
          tierTooltip: `${m.displayName} (${badge || 'Standard'}): ${t.rateSummary}\nClick to inspect LiteLLM pricing`,
          inputUncached: t.inputUncached,
          cacheRead: t.cacheRead,
          outputVisible: t.outputVisible,
          reasoning: t.reasoning,
          totalOutput: t.totalOutput,
          totalTokens: t.totalTokens,
          cacheHitPct: t.cacheHitPct,
          calls: t.calls,
          costUsd: t.costUsd,
          share: metric === 'tokens' ? t.shareTokensPct : t.shareCostPct,
          delta: null,
        });
      }
    }
    expanded.sort((a, b) => (metric === 'tokens' ? b.totalTokens - a.totalTokens : b.costUsd - a.costUsd));
    return expanded;
  }, [models, metric, splitTiers, dark]);

  return (
    <section id="sec-models" className="card" style={{ marginBottom: 14, overflow: 'hidden' }}>
      <div className="card-header">
        <h2 className="card-title">Top Models Leaderboard</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {hasMultiTier && (
            <div className="seg">
              <HoverButton active={!splitTiers} onTrigger={() => setSplitTiers(false)}>
                Merged
              </HoverButton>
              <HoverButton active={splitTiers} onTrigger={() => setSplitTiers(true)}>
                Split Tiers
              </HoverButton>
            </div>
          )}
          <span className="pill tabular">
            {rows.length} {splitTiers ? 'tiers' : 'models'}
          </span>
        </div>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table className="data-table compact-table">
          <thead>
            <tr>
              <th style={{ width: 26 }}>#</th>
              <th>Model</th>
              <th className="num">Tokens</th>
              <th className="num">Cache</th>
              <th className="num">Calls</th>
              <th className="num">API Cost</th>
              <th className="num">Share</th>
              <th className="num">vs Prev</th>
              <th style={{ textAlign: 'left', paddingLeft: 12 }}>Rate / 1M</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={9} style={{ textAlign: 'center', padding: 28, color: 'var(--text-3)' }}>
                  No model usage in this period.
                </td>
              </tr>
            ) : (
              rows.map((m, i) => {
                const color = colorForKey(m.model, i);
                const cols = m.rateColumns;
                const allRaw = cols.every((c) => Boolean(c.raw));
                const hasIn = cols.some((c) => Boolean(c.inRate));
                const hasCache = cols.some((c) => Boolean(c.cacheRate));
                const hasOut = cols.some((c) => Boolean(c.outRate));
                const shareWidth = m.share > 0 ? Math.max(3, Math.min(100, m.share)) : 0;

                return (
                  <tr key={m.rowKey}>
                    <td className="tabular" style={{ color: 'var(--text-3)', fontWeight: 600 }}>
                      {i + 1}
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="color-dot" style={{ background: color }} />
                        <div style={{ minWidth: 0, maxWidth: 182 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontWeight: 600, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {m.displayName}
                            </span>
                            {m.tierBadge && (
                              <span
                                className="pill"
                                style={{
                                  fontSize: 9.5,
                                  padding: '1px 5px',
                                  flexShrink: 0,
                                  color: cols[0]?.color || 'var(--text-2)',
                                }}
                              >
                                {m.tierBadge}
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 10.5, color: 'var(--text-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {m.vendor} · <code>{m.model}</code>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td
                      className="num tabular"
                      style={{ whiteSpace: 'nowrap' }}
                      title={`Uncached in: ${fmtTokens(m.inputUncached)} | Cached: ${fmtTokens(m.cacheRead)} | Out: ${fmtTokens(m.outputVisible)} | Think: ${fmtTokens(m.reasoning)}`}
                    >
                      <div style={{ fontWeight: metric === 'tokens' ? 650 : 500 }}>{fmtTokens(m.totalTokens)}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-3)' }}>
                        in {fmtTokens(m.inputUncached)} · out {fmtTokens(m.totalOutput)}
                      </div>
                    </td>
                    <td className="num tabular" style={{ whiteSpace: 'nowrap' }}>
                      <div>{m.cacheHitPct.toFixed(1)}%</div>
                      <div style={{ fontSize: 11, color: 'var(--text-3)' }}>{fmtTokens(m.cacheRead)}</div>
                    </td>
                    <td className="num tabular" style={{ whiteSpace: 'nowrap' }}>{fmtInt(m.calls)}</td>
                    <td className="num tabular" style={{ fontWeight: metric === 'cost' ? 650 : 500, whiteSpace: 'nowrap' }}>
                      {fmtUsd(m.costUsd)}
                    </td>
                    <td className="num tabular" style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                        <span>{m.share.toFixed(1)}%</span>
                        <span className="share-bar-track" style={{ width: 46, height: 4.5 }}>
                          <span className="share-bar-fill" style={{ width: `${shareWidth}%`, background: color }} />
                        </span>
                      </div>
                    </td>
                    <td className="num tabular" style={{ whiteSpace: 'nowrap' }}>
                      {m.delta === null ? (
                        <span style={{ color: 'var(--text-3)' }}>—</span>
                      ) : (
                        <span className={`badge-delta ${m.delta > 0 ? 'up' : 'down'}`}>
                          {Math.abs(m.delta) > 999 ? '>999%' : `${m.delta > 0 ? '+' : ''}${m.delta.toFixed(0)}%`}
                        </span>
                      )}
                    </td>
                    <td style={{ textAlign: 'left', paddingLeft: 12 }}>
                      <button
                        type="button"
                        className="rate-matrix-btn tabular"
                        style={
                          allRaw
                            ? undefined
                            : { gridTemplateColumns: `28px repeat(${cols.length}, auto)` }
                        }
                        onClick={() => onInspectModel(m.model)}
                        title={m.tierTooltip}
                      >
                        {allRaw ? (
                          <span style={{ color: 'var(--text-3)' }}>{cols[0]?.raw || 'unpriced'}</span>
                        ) : (
                          <>
                            {m.showColumnHeaders && (
                              <>
                                <span className="rate-matrix-k" aria-hidden="true" />
                                {cols.map((col) => {
                                  const pctText = fmtTierSharePct(col.sharePct);
                                  return (
                                    <span
                                      key={`h-${col.key}`}
                                      className={`rate-matrix-head${col.isPrimary ? ' is-primary' : ''}`}
                                      style={{ color: col.color }}
                                    >
                                      {col.label}
                                      {pctText && <span className="rate-matrix-pct">{pctText}</span>}
                                    </span>
                                  );
                                })}
                              </>
                            )}
                            {hasIn && (
                              <>
                                <span className="rate-matrix-k">in</span>
                                {cols.map((col) => (
                                  <span
                                    key={`in-${col.key}`}
                                    className={`rate-matrix-v${col.isPrimary ? ' is-primary' : ''}`}
                                    style={{ color: col.color }}
                                  >
                                    {col.inRate || '—'}
                                  </span>
                                ))}
                              </>
                            )}
                            {hasCache && (
                              <>
                                <span className="rate-matrix-k">cache</span>
                                {cols.map((col) => (
                                  <span
                                    key={`cr-${col.key}`}
                                    className={`rate-matrix-v${col.isPrimary ? ' is-primary' : ''}`}
                                    style={{ color: col.color }}
                                  >
                                    {col.cacheRate || '—'}
                                  </span>
                                ))}
                              </>
                            )}
                            {hasOut && (
                              <>
                                <span className="rate-matrix-k">out</span>
                                {cols.map((col) => (
                                  <span
                                    key={`out-${col.key}`}
                                    className={`rate-matrix-v${col.isPrimary ? ' is-primary' : ''}`}
                                    style={{ color: col.color }}
                                  >
                                    {col.outRate || '—'}
                                  </span>
                                ))}
                              </>
                            )}
                          </>
                        )}
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
