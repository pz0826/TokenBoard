import React, { useEffect, useState } from 'react';
import { X, RefreshCw } from 'lucide-react';
import { fetchPricing, triggerSync, type PricingResponse } from '../api';

interface PricingModalProps {
  open: boolean;
  highlightModel: string | null;
  onClose: () => void;
  onRefreshed: () => void;
}

export const PricingModal: React.FC<PricingModalProps> = ({ open, highlightModel, onClose, onRefreshed }) => {
  const [data, setData] = useState<PricingResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = async () => {
    const res = await fetchPricing();
    setData(res);
  };

  useEffect(() => {
    if (open) void load();
  }, [open]);

  if (!open) return null;

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await triggerSync({ refreshPricing: true });
      await load();
      onRefreshed();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.58)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        zIndex: 50,
      }}
    >
      <div
        className="card"
        onClick={(e) => e.stopPropagation()}
        style={{ width: '100%', maxWidth: 820, maxHeight: '82vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
      >
        <div className="card-header" style={{ borderBottom: '1px solid var(--border)', paddingBottom: 12 }}>
          <div>
            <h2 className="card-title">LiteLLM Pricing Table (USD / 1M Tokens)</h2>
            <p className="card-subtitle tabular">
              Snapshot {data?.meta.effectiveDate || '—'} · {data?.meta.source || '—'} · {data?.meta.modelsCount || 0} models
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="ctrl-btn" onClick={handleRefresh} disabled={refreshing}>
              <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
              <span>Refresh from LiteLLM</span>
            </button>
            <button className="ctrl-btn" onClick={onClose} style={{ padding: '5px 8px' }}>
              <X size={14} />
            </button>
          </div>
        </div>

        <div style={{ overflowY: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Model</th>
                <th className="num">Input / 1M</th>
                <th className="num">Cache Read</th>
                <th className="num">Cache Write</th>
                <th className="num">Output / Think</th>
                <th>Long-Context Tier</th>
              </tr>
            </thead>
            <tbody>
              {(data?.models || []).map((m) => {
                const isHl = highlightModel && m.model === highlightModel;
                return (
                  <tr key={m.model} style={{ background: isHl ? 'var(--accent-soft)' : undefined }}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{m.displayName}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-3)' }}>
                        {m.vendor} · <code>{m.model}</code>
                      </div>
                    </td>
                    {m.found ? (
                      <>
                        <td className="num tabular">${m.inputPerM}</td>
                        <td className="num tabular">${m.cacheReadPerM}</td>
                        <td className="num tabular" style={{ color: 'var(--text-3)' }}>
                          {m.cacheWritePerM != null ? `$${m.cacheWritePerM}` : 'Implicit ($0)'}
                        </td>
                        <td className="num tabular">${m.outputPerM}</td>
                        <td style={{ fontSize: 11.5, color: 'var(--text-2)' }} className="tabular">
                          {m.tier
                            ? `>${Math.round(m.tier.threshold / 1000)}k: $${m.tier.inputPerM} / $${m.tier.cacheReadPerM} / $${m.tier.outputPerM}`
                            : 'Flat'}
                        </td>
                      </>
                    ) : (
                      <td colSpan={5} style={{ color: 'var(--negative)', fontSize: 12 }}>
                        Unpriced in current LiteLLM catalog
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
