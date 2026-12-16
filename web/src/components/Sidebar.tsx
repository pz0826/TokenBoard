import React, { useEffect, useState } from 'react';
import {
  LayoutDashboard,
  ListTree,
  RefreshCw,
  Sun,
  Moon,
  Tag,
  Settings,
  ChevronDown,
} from 'lucide-react';
import type { MetaResponse } from '../api';
import { HoverButton } from '../hooks/useHoverTrigger';
import { colorForKey, fmtResetCountdown, quotaBarColor, startNativeWindowDrag } from '../theme';

export type AppTab = 'overview' | 'sessions' | 'settings';

type SidebarSectionKey = 'views' | 'devices' | 'tools' | 'quota';
type CollapsedState = Record<SidebarSectionKey, boolean>;

const COLLAPSE_STORAGE_KEY = 'tokenboard-sidebar-collapsed-v1';

function loadCollapsedState(): CollapsedState {
  const fallback: CollapsedState = { views: false, devices: false, tools: false, quota: false };
  try {
    const raw = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<CollapsedState>;
    return {
      views: Boolean(parsed.views),
      devices: Boolean(parsed.devices),
      tools: Boolean(parsed.tools),
      quota: Boolean(parsed.quota),
    };
  } catch {
    return fallback;
  }
}

interface SidebarProps {
  meta: MetaResponse | null;
  activeTab: AppTab;
  device: string;
  tool: string;
  dark: boolean;
  syncing: boolean;
  isNativeMac: boolean;
  onTab: (t: AppTab) => void;
  onDevice: (d: string) => void;
  onTool: (t: string) => void;
  onToggleTheme: () => void;
  onSync: () => void;
  onOpenPricing: () => void;
}

const CollapsibleSection: React.FC<{
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}> = ({ title, collapsed, onToggle, children }) => (
  <div className="nav-group">
    <button
      type="button"
      className="nav-group-toggle"
      aria-expanded={!collapsed}
      onClick={onToggle}
    >
      <span>{title}</span>
      <ChevronDown size={12} className={`nav-group-chevron ${collapsed ? 'collapsed' : ''}`} />
    </button>
    {!collapsed && children}
  </div>
);

export const Sidebar: React.FC<SidebarProps> = ({
  meta,
  activeTab,
  device,
  tool,
  dark,
  syncing,
  isNativeMac,
  onTab,
  onDevice,
  onTool,
  onToggleTheme,
  onSync,
  onOpenPricing,
}) => {
  const [collapsed, setCollapsed] = useState<CollapsedState>(loadCollapsedState);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(collapsed));
    } catch {}
  }, [collapsed]);

  const toggleSection = (key: SidebarSectionKey) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const lastSyncStr = meta?.lastSync?.finishedAt
    ? new Date(meta.lastSync.finishedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '—';

  const deviceStatusMap = meta?.lastSync?.devices || {};

  return (
    <aside className="sidebar">
      {/* Immersive macOS traffic-light safe drag strip + gradient TokenBoard wordmark */}
      <div
        className="sidebar-brand"
        style={{ paddingTop: isNativeMac ? 42 : 18 }}
        onMouseDown={startNativeWindowDrag}
      >
        <div className="brand-wordmark">TokenBoard</div>
        <div className="brand-sub tabular">Synced {lastSyncStr}</div>
      </div>

      <div className="sidebar-scroll">
        {/* Views */}
        <CollapsibleSection
          title="Views"
          collapsed={collapsed.views}
          onToggle={() => toggleSection('views')}
        >
          <HoverButton
            className="nav-item"
            active={activeTab === 'overview'}
            onTrigger={() => onTab('overview')}
          >
            <LayoutDashboard size={14} />
            <span>Overview</span>
          </HoverButton>

          <HoverButton
            className="nav-item"
            active={activeTab === 'sessions'}
            onTrigger={() => onTab('sessions')}
          >
            <ListTree size={14} />
            <span>Sessions</span>
          </HoverButton>
        </CollapsibleSection>

        {/* Devices */}
        <CollapsibleSection
          title="Devices"
          collapsed={collapsed.devices}
          onToggle={() => toggleSection('devices')}
        >
          <HoverButton
            className="nav-item"
            active={device === 'all'}
            onTrigger={() => onDevice('all')}
          >
            <span className="status-dot" style={{ background: 'var(--accent)' }} />
            <span>All Devices</span>
            <span className="nav-badge tabular">{meta?.devices.length || 0}</span>
          </HoverButton>
          {(meta?.devices || []).map((d) => {
            const info = deviceStatusMap[d];
            const ok = info ? info.ok : true;
            return (
              <HoverButton
                key={d}
                className="nav-item"
                active={device === d}
                onTrigger={() => onDevice(d)}
                title={
                  info?.ok
                    ? info.source === 'hub'
                      ? 'Synced via Hub'
                      : `Synced (${info.scannedFiles ?? 0} files)`
                    : info?.error
                }
              >
                <span className="status-dot" style={{ background: ok ? '#10b981' : '#ef4444' }} />
                <span className="nav-ellipsis">{d}</span>
              </HoverButton>
            );
          })}
        </CollapsibleSection>

        {/* Tools */}
        <CollapsibleSection
          title="Tools"
          collapsed={collapsed.tools}
          onToggle={() => toggleSection('tools')}
        >
          <HoverButton
            className="nav-item"
            active={tool === 'all'}
            onTrigger={() => onTool('all')}
          >
            <span className="status-dot" style={{ background: 'var(--text-3)' }} />
            <span>All Tools</span>
          </HoverButton>
          {(meta?.tools || []).map((t, i) => (
            <HoverButton
              key={t.id}
              className="nav-item"
              active={tool === t.id}
              onTrigger={() => onTool(t.id)}
            >
              <span className="status-dot" style={{ background: colorForKey(t.id, i) }} />
              <span className="nav-ellipsis">{t.label}</span>
            </HoverButton>
          ))}
        </CollapsibleSection>

        {/* Plan Quota widget (shows connected accounts' remaining % & reset countdown) */}
        {(() => {
          const connectedQuotas = (meta?.quotas?.providers || []).filter(
            (p) => p.status === 'connected' && p.windows.length > 0
          );
          if (connectedQuotas.length === 0) return null;
          return (
            <CollapsibleSection
              title="Plan Quota"
              collapsed={collapsed.quota}
              onToggle={() => toggleSection('quota')}
            >
              <button
                type="button"
                onClick={() => onTab('settings')}
                style={{
                  appearance: 'none',
                  border: '1px solid var(--border)',
                  background: 'var(--surface)',
                  borderRadius: 8,
                  padding: '8px 9px',
                  cursor: 'pointer',
                  textAlign: 'left',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'stretch',
                  gap: 8,
                  width: '100%',
                  boxSizing: 'border-box',
                }}
                title="View full Plan Quota & sync settings"
              >
                {connectedQuotas.map((p) => (
                  <div key={p.provider} style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, width: '100%' }}>
                      <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text)' }}>{p.label}</span>
                      {p.planLabel && (
                        <span className="pill" style={{ fontSize: 9.5, padding: '0px 5px' }}>
                          {p.planLabel}
                        </span>
                      )}
                    </div>
                    {p.windows.slice(0, 3).map((w) => {
                      const barColor = quotaBarColor(w.remainingPct);
                      const cd = fmtResetCountdown(w.resetsAtMs);
                      return (
                        <div key={w.bucketId || w.label} className="tabular" style={{ width: '100%' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--text-2)', marginBottom: 3, width: '100%' }}>
                            <span>{w.label}</span>
                            <span style={{ fontWeight: 600, color: barColor }}>
                              {w.remainingPct.toFixed(0)}% left
                            </span>
                          </div>
                          <div style={{ width: '100%', height: 4, borderRadius: 999, background: 'var(--surface-2)', overflow: 'hidden' }}>
                            <div
                              style={{
                                height: '100%',
                                width: `${w.remainingPct <= 0 ? 0 : Math.max(2, Math.min(100, w.remainingPct))}%`,
                                background: barColor,
                                borderRadius: 999,
                              }}
                            />
                          </div>
                          {cd && (
                            <div style={{ fontSize: 9.5, color: 'var(--text-3)', marginTop: 2, textAlign: 'right' }}>
                              Resets in {cd}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </button>
            </CollapsibleSection>
          );
        })()}
      </div>

      {/* Bottom 4 vertical rows matching Overview / Sessions sidebar nav style */}
      <div className="sidebar-footer">
        <div className="nav-group">
          <button
            type="button"
            className="nav-item"
            onClick={onSync}
            disabled={syncing}
            title={`Incremental sync all devices (last ${lastSyncStr})`}
          >
            <RefreshCw size={14} className={syncing ? 'spin' : ''} />
            <span>{syncing ? 'Syncing…' : 'Sync'}</span>
          </button>

          <button
            type="button"
            className="nav-item"
            onClick={onOpenPricing}
            title="Inspect LiteLLM unit pricing rates"
          >
            <Tag size={14} />
            <span>LiteLLM Rates</span>
          </button>

          <button
            type="button"
            className="nav-item"
            onClick={onToggleTheme}
            title={dark ? 'Switch to Light theme' : 'Switch to Dark theme'}
          >
            {dark ? <Sun size={14} /> : <Moon size={14} />}
            <span>{dark ? 'Light Mode' : 'Dark Mode'}</span>
          </button>

          <HoverButton
            className="nav-item"
            active={activeTab === 'settings'}
            onTrigger={() => onTab('settings')}
          >
            <Settings size={14} />
            <span>Settings</span>
          </HoverButton>
        </div>
      </div>
    </aside>
  );
};
