import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { DashboardResponse, Metric } from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { colorForKey, fmtInt, fmtTokens, fmtUsd } from '../theme';

interface BreakdownPanelsProps {
  devices: DashboardResponse['devices'];
  tools: DashboardResponse['tools'];
  projects: DashboardResponse['projects'];
  sessions: DashboardResponse['sessions'];
  metric: Metric;
  onSelectSession?: (sessionId: string) => void;
}

export const BreakdownPanels: React.FC<BreakdownPanelsProps> = ({
  devices,
  tools,
  projects,
  sessions,
  metric,
  onSelectSession,
}) => {
  const [tab, setTab] = useState<'projects' | 'sessions'>('projects');

  return (
    <section id="sec-breakdown" className="two-col">
      {/* Left column: By Device + By Tool */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="card" style={{ paddingBottom: 12 }}>
          <div className="card-header">
            <h2 className="card-title">By Device</h2>
          </div>
          <div style={{ padding: '0 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            {devices.map((d, i) => {
              const color = colorForKey(d.device, i);
              const share = metric === 'tokens' ? d.shareTokensPct : d.shareCostPct;
              return (
                <div key={d.device}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
                      <span className="color-dot" style={{ background: color }} />
                      {d.device}
                    </span>
                    <span className="tabular" style={{ fontWeight: 600 }}>
                      {metric === 'tokens' ? fmtTokens(d.totalTokens) : fmtUsd(d.costUsd)}
                      <span style={{ color: 'var(--text-3)', fontWeight: 400, marginLeft: 6, fontSize: 11.5 }}>
                        {share.toFixed(1)}%
                      </span>
                    </span>
                  </div>
                  <div style={{ height: 6, background: 'var(--surface-2)', borderRadius: 999, overflow: 'hidden', marginBottom: 4 }}>
                    <div style={{ width: `${Math.min(100, share)}%`, height: '100%', background: color, borderRadius: 999 }} />
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, lineHeight: 1.45 }} className="tabular">
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      <span>{fmtInt(d.calls)} calls</span>
                      <span>{fmtInt(d.sessions)} sessions</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', textAlign: 'right' }}>
                      <span>{metric === 'tokens' ? fmtUsd(d.costUsd) : `${fmtTokens(d.totalTokens)} tokens`}</span>
                      <span>{d.cacheHitPct.toFixed(1)}% cache</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card" style={{ paddingBottom: 12 }}>
          <div className="card-header">
            <h2 className="card-title">By Tool</h2>
          </div>
          <div style={{ padding: '0 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
            {tools.map((t, i) => {
              const color = colorForKey(t.tool, i);
              const share = metric === 'tokens' ? t.shareTokensPct : t.shareCostPct;
              return (
                <div key={t.tool}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
                      <span className="color-dot" style={{ background: color }} />
                      {t.label}
                    </span>
                    <span className="tabular" style={{ fontWeight: 600 }}>
                      {metric === 'tokens' ? fmtTokens(t.totalTokens) : fmtUsd(t.costUsd)}
                      <span style={{ color: 'var(--text-3)', fontWeight: 400, marginLeft: 6, fontSize: 11.5 }}>
                        {share.toFixed(1)}%
                      </span>
                    </span>
                  </div>
                  <div style={{ height: 6, background: 'var(--surface-2)', borderRadius: 999, overflow: 'hidden', marginBottom: 4 }}>
                    <div style={{ width: `${Math.min(100, share)}%`, height: '100%', background: color, borderRadius: 999 }} />
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, lineHeight: 1.45 }} className="tabular">
                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                      <span>{fmtInt(t.calls)} calls</span>
                      <span>{fmtInt(t.sessions)} sessions</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', textAlign: 'right' }}>
                      <span>{metric === 'tokens' ? fmtUsd(t.costUsd) : `${fmtTokens(t.totalTokens)} tokens`}</span>
                      <span>{t.cacheHitPct.toFixed(1)}% cache</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Right column: Tabbed Projects & Top Sessions (unified across all devices) */}
      <div className="card" style={{ overflow: 'hidden' }}>
        <div className="card-header">
          <h2 className="card-title">{tab === 'projects' ? 'By Project (All Devices)' : 'Top Sessions'}</h2>
          <div className="seg">
            <HoverButton active={tab === 'projects'} onTrigger={() => setTab('projects')}>
              Projects ({projects.length})
            </HoverButton>
            <HoverButton active={tab === 'sessions'} onTrigger={() => setTab('sessions')}>
              Top Sessions ({sessions.length})
            </HoverButton>
          </div>
        </div>

        <div style={{ overflowX: 'auto', maxHeight: 470, overflowY: 'auto' }}>
          {tab === 'projects' ? (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Scope</th>
                  <th className="num">Tokens</th>
                  <th className="num">Cache</th>
                  <th className="num">Sessions</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => (
                  <tr key={p.project}>
                    <td style={{ fontWeight: 600, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.project}>
                      {p.project}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {p.devices.map((d) => (
                          <span key={d} className="pill" style={{ fontSize: 10.5 }}>{d}</span>
                        ))}
                      </div>
                    </td>
                    <td className="num tabular" style={{ fontWeight: metric === 'tokens' ? 650 : 400 }}>
                      {fmtTokens(p.totalTokens)}
                    </td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>{p.cacheHitPct.toFixed(1)}%</td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>{fmtInt(p.sessions)}</td>
                    <td className="num tabular" style={{ fontWeight: metric === 'cost' ? 650 : 400 }}>
                      {fmtUsd(p.costUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Model</th>
                  <th className="num">Tokens</th>
                  <th className="num">Calls</th>
                  <th className="num">Cost</th>
                  <th style={{ width: 22 }} />
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr
                    key={s.sessionId}
                    onClick={() => onSelectSession?.(s.sessionId)}
                    style={{ cursor: onSelectSession ? 'pointer' : 'default' }}
                    title="Click to inspect turn-by-turn session details"
                  >
                    <td style={{ maxWidth: 300 }}>
                      <div
                        style={{ fontWeight: 550, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                        title={s.title}
                      >
                        {s.title}
                      </div>
                      <div style={{ display: 'flex', gap: 5, marginTop: 3, alignItems: 'center', fontSize: 10.5, color: 'var(--text-3)' }}>
                        <span className="pill" style={{ fontSize: 10 }}>{s.device}</span>
                        <span className="pill" style={{ fontSize: 10 }}>{s.toolLabel}</span>
                        <span>{s.project}</span>
                      </div>
                    </td>
                    <td style={{ fontSize: 12, color: 'var(--text-2)', whiteSpace: 'nowrap' }}>{s.model}</td>
                    <td className="num tabular" style={{ fontWeight: metric === 'tokens' ? 650 : 400 }}>
                      <div>{fmtTokens(s.totalTokens)}</div>
                      <div style={{ fontSize: 10.5, color: 'var(--text-3)' }}>{s.cacheHitPct.toFixed(0)}% cache</div>
                    </td>
                    <td className="num tabular" style={{ color: 'var(--text-2)' }}>{fmtInt(s.calls)}</td>
                    <td className="num tabular" style={{ fontWeight: metric === 'cost' ? 650 : 400 }}>
                      {fmtUsd(s.costUsd)}
                    </td>
                    <td style={{ color: 'var(--text-3)', paddingLeft: 4 }}>
                      <ChevronRight size={13} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </section>
  );
};
