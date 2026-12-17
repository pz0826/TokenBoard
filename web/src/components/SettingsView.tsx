import React, { useEffect, useRef, useState } from 'react';
import {
  Zap,
  Palette,
  Sliders,
  Database,
  RotateCcw,
  RefreshCw,
  Tag,
  Sun,
  Moon,
  Sparkles,
  Check,
  Network,
  Gauge,
  Copy,
  Shield,
  LogOut,
  KeyRound,
  AlertTriangle,
  ExternalLink,
} from 'lucide-react';
import {
  disconnectHubApi,
  fetchConfig,
  joinHubInviteApi,
  refreshQuotaApi,
  saveConfigApi,
  testHubApi,
  type AppConfigResponse,
  type HubTestResponse,
  type MetaResponse,
  type Metric,
  type Period,
  type QuotaSnapshot,
  type SyncOutcome,
} from '../api';
import { useSettings } from '../settings';
import { HoverButton } from '../hooks/useHoverTrigger';
import {
  colorForKey,
  EDITABLE_MODEL_GROUPS,
  fmtInt,
  fmtResetCountdown,
  PALETTE_PRESETS,
  quotaBarColor,
  type PalettePresetId,
} from '../theme';

type SettingsSection = 'general' | 'appearance' | 'interaction' | 'hub' | 'quotas' | 'data';

const SECTION_STORAGE_KEY = 'tokenboard.settingsSection';

interface SettingsViewProps {
  meta: MetaResponse | null;
  dark: boolean;
  syncing: boolean;
  onToggleTheme: () => void;
  onSync: (opts?: { force?: boolean; refreshPricing?: boolean }) => Promise<SyncOutcome> | void;
  onOpenPricing: () => void;
  onApplyDefaultPeriod: (p: Period) => void;
  onApplyDefaultMetric: (m: Metric) => void;
  onRefreshMeta?: () => void;
}

const ToggleSwitch: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }> = ({
  checked,
  onChange,
  label,
  disabled,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    className={`switch ${checked ? 'on' : ''}`}
    onClick={() => onChange(!checked)}
  >
    <span className="switch-thumb" />
  </button>
);

function sourceBadgeLabel(sourceKind?: string): string {
  if (sourceKind === 'codex-rpc') return 'codex CLI';
  if (sourceKind === 'local-logs') return 'Local logs';
  return 'agy CLI';
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  meta,
  dark,
  syncing,
  onToggleTheme,
  onSync,
  onOpenPricing,
  onApplyDefaultPeriod,
  onApplyDefaultMetric,
  onRefreshMeta,
}) => {
  const { settings, updateSettings, setCustomColor, resetColors, resetAllSettings } = useSettings();

  const [section, setSection] = useState<SettingsSection>(() => {
    try {
      const saved = window.sessionStorage.getItem(SECTION_STORAGE_KEY) as SettingsSection | null;
      if (saved && ['general', 'appearance', 'interaction', 'hub', 'quotas', 'data'].includes(saved)) {
        return saved;
      }
    } catch {}
    return 'general';
  });

  const selectSection = (next: SettingsSection) => {
    setSection(next);
    try {
      window.sessionStorage.setItem(SECTION_STORAGE_KEY, next);
    } catch {}
  };

  // Interactive Hover Test Playground state
  const [demoTab, setDemoTab] = useState<'Alpha' | 'Beta' | 'Gamma' | 'Delta'>('Alpha');
  const [demoCount, setDemoCount] = useState(0);
  const [demoLastTime, setDemoLastTime] = useState<string>('Not triggered yet');
  const [pulse, setPulse] = useState(false);

  // Device & Family Tailscale Hub v2 state
  const [cfg, setCfg] = useState<AppConfigResponse | null>(null);
  const [deviceName, setDeviceName] = useState('');
  const [shareTitles, setShareTitles] = useState(true);
  const [inviteString, setInviteString] = useState('');
  const [joiningHub, setJoiningHub] = useState(false);
  const [savingCfg, setSavingCfg] = useState(false);
  const [cfgNotice, setCfgNotice] = useState<string | null>(null);
  const [cfgErr, setCfgErr] = useState<string | null>(null);
  const [hubTest, setHubTest] = useState<HubTestResponse | null>(null);
  const [testingHub, setTestingHub] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [purgeHubData, setPurgeHubData] = useState(false);
  const [purgeLocalRemoteData, setPurgeLocalRemoteData] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectOfflineErr, setDisconnectOfflineErr] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const cfgOpSeqRef = useRef(0);

  // Quota state
  const [quotaData, setQuotaData] = useState<QuotaSnapshot | null>(meta?.quotas || null);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [savingQuotaCfg, setSavingQuotaCfg] = useState(false);

  useEffect(() => {
    if (meta?.quotas) setQuotaData(meta.quotas);
  }, [meta?.quotas]);

  const reloadConfig = () => {
    fetchConfig()
      .then((c) => {
        setCfg(c);
        setDeviceName(c.deviceName);
        setShareTitles(c.hub.shareTitles);
      })
      .catch(() => {});
  };

  useEffect(() => {
    reloadConfig();
  }, [meta?.config?.hubStatus]);

  const handleSaveDeviceAndPrivacy = async () => {
    const seq = ++cfgOpSeqRef.current;
    setSavingCfg(true);
    setCfgNotice(null);
    setCfgErr(null);
    try {
      const res = await saveConfigApi({
        deviceName: deviceName.trim() || cfg?.hostname || 'My-Device',
        hub: { shareTitles },
      });
      if (cfgOpSeqRef.current !== seq) return;
      setCfg(res.config);
      setDeviceName(res.config.deviceName);
      setShareTitles(res.config.hub.shareTitles);
      setCfgNotice('Saved — syncing…');
      const syncRes = await onSync();
      if (cfgOpSeqRef.current !== seq) return;
      if (!syncRes || syncRes.ok) {
        setCfgNotice('Saved & synced');
      } else if (syncRes.skipped) {
        setCfgNotice('Saved — background sync already in progress');
      } else {
        setCfgNotice(null);
        setCfgErr(syncRes.hubError ? `Saved locally — Hub sync failed: ${syncRes.hubError}` : (syncRes.error || 'Sync failed'));
      }
    } catch (e) {
      if (cfgOpSeqRef.current !== seq) return;
      setCfgErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingCfg(false);
    }
  };

  const handleJoinHub = async () => {
    if (!inviteString.trim()) return;
    const seq = ++cfgOpSeqRef.current;
    setJoiningHub(true);
    setCfgNotice(null);
    setCfgErr(null);
    setHubTest(null);
    try {
      const res = await joinHubInviteApi({
        inviteString: inviteString.trim(),
        deviceName: deviceName.trim() || undefined,
        shareTitles,
      });
      if (cfgOpSeqRef.current !== seq) return;
      setCfg(res.config);
      setDeviceName(res.config.deviceName);
      setShareTitles(res.config.hub.shareTitles);
      setInviteString('');
      setConfirmDisconnect(false);
      setDisconnectOfflineErr(null);
      const hubLabel = res.hubName || 'Family Hub';
      setCfgNotice(`Joined ${hubLabel} — uploading local history & syncing…`);
      const syncRes = await onSync();
      if (cfgOpSeqRef.current !== seq) return;
      if (!syncRes || syncRes.ok) {
        setCfgNotice(`Joined ${hubLabel} & synced`);
      } else if (syncRes.skipped) {
        setCfgNotice(`Joined ${hubLabel} — sync already in progress`);
      } else {
        setCfgNotice(null);
        setCfgErr(syncRes.hubError ? `Joined ${hubLabel}, but Hub sync failed: ${syncRes.hubError}` : (syncRes.error || 'Sync failed'));
      }
    } catch (e) {
      if (cfgOpSeqRef.current !== seq) return;
      setCfgErr(e instanceof Error ? e.message : String(e));
    } finally {
      setJoiningHub(false);
    }
  };

  const handleDisconnectHub = async (forceLocalOnly = false) => {
    const seq = ++cfgOpSeqRef.current;
    setDisconnecting(true);
    setCfgNotice(null);
    setCfgErr(null);
    setDisconnectOfflineErr(null);
    setHubTest(null);
    try {
      const res = await disconnectHubApi({ purgeHubData, purgeLocalRemoteData, forceLocalOnly });
      if (cfgOpSeqRef.current !== seq) return;
      if (!res.ok && res.hubOffline) {
        setDisconnectOfflineErr(res.error || 'Hub is unreachable; Hub history was not deleted yet.');
        return;
      }
      setCfg(res.config);
      setConfirmDisconnect(false);
      setPurgeHubData(false);
      setPurgeLocalRemoteData(false);
      setDisconnectOfflineErr(null);
      const offlineNote = res.leaveRes?.offline
        ? ' (Hub was unreachable — revoke this device in Hub Admin if needed)'
        : '';
      setCfgNotice(
        res.purgedLocalCalls > 0
          ? `Disconnected from Hub and removed ${fmtInt(res.purgedLocalCalls)} cached remote calls${offlineNote}`
          : `Disconnected from Hub (Local Only mode)${offlineNote}`
      );
      onRefreshMeta?.();
    } catch (e) {
      setCfgErr(e instanceof Error ? e.message : String(e));
    } finally {
      setDisconnecting(false);
    }
  };

  const handleTestHub = async () => {
    setTestingHub(true);
    setHubTest(null);
    setCfgErr(null);
    try {
      const res = await testHubApi();
      setHubTest(res);
      if (!res.ok && res.code === 'device_revoked') {
        reloadConfig();
        onRefreshMeta?.();
      }
    } catch (e) {
      setHubTest({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setTestingHub(false);
    }
  };

  const handleRefreshQuota = async () => {
    setRefreshingQuota(true);
    try {
      const snap = await refreshQuotaApi();
      setQuotaData(snap);
      onRefreshMeta?.();
    } finally {
      setRefreshingQuota(false);
    }
  };

  const handleToggleQuotaProvider = async (patch: { enableCodex?: boolean; enableAntigravityCli?: boolean }) => {
    setSavingQuotaCfg(true);
    try {
      const res = await saveConfigApi({
        quota: {
          enableCodex: patch.enableCodex ?? cfg?.quota.enableCodex ?? true,
          enableAntigravityCli: patch.enableAntigravityCli ?? cfg?.quota.enableAntigravityCli ?? true,
        },
      });
      setCfg(res.config);
      await handleRefreshQuota();
    } finally {
      setSavingQuotaCfg(false);
    }
  };

  const fireExample = () => {
    setDemoCount((c) => c + 1);
    setDemoLastTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    setPulse(true);
    window.setTimeout(() => setPulse(false), 360);
  };

  const hasCustomColors = Object.keys(settings.customColors).length > 0;
  const hubDotColor =
    cfg?.hub.status === 'connected'
      ? meta?.lastSync?.hub?.ok === false
        ? '#f59e0b'
        : '#10b981'
      : cfg?.hub.status === 'revoked'
        ? '#ef4444'
        : '#71717a';

  return (
    <div className="settings-shell">
      {/* Left Categorized Settings Navigation (Click-only — never hover-triggered) */}
      <nav className="settings-nav" aria-label="Settings categories">
        <div className="settings-nav-group">
          <div className="settings-nav-group-label">Preferences</div>
          <button
            type="button"
            className={`settings-nav-item ${section === 'general' ? 'active' : ''}`}
            onClick={() => selectSection('general')}
          >
            <Sliders size={14} />
            <span>General</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${section === 'appearance' ? 'active' : ''}`}
            onClick={() => selectSection('appearance')}
          >
            <Palette size={14} />
            <span>Appearance</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${section === 'interaction' ? 'active' : ''}`}
            onClick={() => selectSection('interaction')}
          >
            <Zap size={14} />
            <span>Interaction</span>
          </button>
        </div>

        <div className="settings-nav-group">
          <div className="settings-nav-group-label">Connections & Data</div>
          <button
            type="button"
            className={`settings-nav-item ${section === 'hub' ? 'active' : ''}`}
            onClick={() => selectSection('hub')}
          >
            <Network size={14} />
            <span style={{ flex: 1 }}>Sync & Hub</span>
            <span className="status-dot" style={{ background: hubDotColor }} />
          </button>
          <button
            type="button"
            className={`settings-nav-item ${section === 'quotas' ? 'active' : ''}`}
            onClick={() => selectSection('quotas')}
          >
            <Gauge size={14} />
            <span>Quotas</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item ${section === 'data' ? 'active' : ''}`}
            onClick={() => selectSection('data')}
          >
            <Database size={14} />
            <span>Data & Pricing</span>
          </button>
        </div>
      </nav>

      {/* Right Active Settings Panel */}
      <div className="settings-panel">
        {/* 1. GENERAL */}
        {section === 'general' && (
          <>
            <div className="settings-panel-header">
              <h1 className="settings-panel-title">General</h1>
            </div>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Startup Defaults</div>

              <div className="setting-row">
                <div>
                  <div className="setting-label">Default Time Period</div>
                  <div className="setting-desc">Initial date range selected when TokenBoard launches</div>
                </div>
                <div className="seg">
                  {(['today', '7d', '30d', '90d', 'all'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={settings.defaultPeriod === p ? 'active' : ''}
                      onClick={() => {
                        updateSettings({ defaultPeriod: p });
                        onApplyDefaultPeriod(p);
                      }}
                    >
                      {p === 'today' ? 'Today' : p.toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>

              <div className="setting-row" style={{ borderBottom: 'none', paddingBottom: 0 }}>
                <div>
                  <div className="setting-label">Default Metric</div>
                  <div className="setting-desc">Primary metric displayed across charts and rankings on launch</div>
                </div>
                <div className="seg">
                  <button
                    type="button"
                    className={settings.defaultMetric === 'cost' ? 'active' : ''}
                    onClick={() => {
                      updateSettings({ defaultMetric: 'cost' });
                      onApplyDefaultMetric('cost');
                    }}
                  >
                    $ Cost
                  </button>
                  <button
                    type="button"
                    className={settings.defaultMetric === 'tokens' ? 'active' : ''}
                    onClick={() => {
                      updateSettings({ defaultMetric: 'tokens' });
                      onApplyDefaultMetric('tokens');
                    }}
                  >
                    Tokens
                  </button>
                </div>
              </div>
            </section>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="setting-row" style={{ borderBottom: 'none', padding: 0 }}>
                <div>
                  <div className="setting-label">Reset UI Preferences</div>
                  <div className="setting-desc">
                    Restore default period, metric, hover behavior, and color palette without affecting your Hub pairing or local database
                  </div>
                </div>
                <button type="button" className="ctrl-btn" onClick={resetAllSettings}>
                  <RotateCcw size={12.5} />
                  <span>Reset Defaults</span>
                </button>
              </div>
            </section>
          </>
        )}

        {/* 2. APPEARANCE */}
        {section === 'appearance' && (
          <>
            <div className="settings-panel-header">
              <h1 className="settings-panel-title">Appearance</h1>
            </div>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Interface Theme</div>
              <div className="setting-row" style={{ borderBottom: 'none', paddingBottom: 0, paddingTop: 2 }}>
                <div>
                  <div className="setting-label">Color Mode</div>
                  <div className="setting-desc">Switch between dark and light surface theme</div>
                </div>
                <div className="seg">
                  <button type="button" className={dark ? 'active' : ''} onClick={() => !dark && onToggleTheme()}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Moon size={12} /> Dark
                    </span>
                  </button>
                  <button type="button" className={!dark ? 'active' : ''} onClick={() => dark && onToggleTheme()}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Sun size={12} /> Light
                    </span>
                  </button>
                </div>
              </div>
            </section>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
                <div className="settings-card-subhead" style={{ marginBottom: 0 }}>Model Family Colors</div>
                {hasCustomColors && (
                  <button type="button" className="ctrl-btn" onClick={resetColors}>
                    <RotateCcw size={12} />
                    <span>Reset Custom Swatches</span>
                  </button>
                )}
              </div>

              <div className="preset-grid">
                {(['harmonic', 'monochrome', 'vivid'] as PalettePresetId[]).map((pid) => {
                  const p = PALETTE_PRESETS[pid];
                  const active = settings.palettePreset === pid;
                  return (
                    <button
                      key={pid}
                      type="button"
                      className={`preset-card ${active ? 'active' : ''}`}
                      onClick={() => updateSettings({ palettePreset: pid })}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                        <span style={{ fontWeight: 650, fontSize: 12.5, color: 'var(--text)' }}>{p.name}</span>
                        {active && <Check size={14} color="var(--accent)" />}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-3)', lineHeight: 1.35, textAlign: 'left' }}>
                        {p.description}
                      </div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 4, width: '100%' }}>
                        <div className="swatch-strip" title="Gemini ladder">
                          {p.ladders.gemini.map((hex, i) => (
                            <span key={i} style={{ background: hex, flex: 1 }} />
                          ))}
                        </div>
                        <div className="swatch-strip" title="GPT ladder">
                          {p.ladders.gpt.map((hex, i) => (
                            <span key={i} style={{ background: hex, flex: 1 }} />
                          ))}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12, marginTop: 14 }}>
                {EDITABLE_MODEL_GROUPS.map((grp) => (
                  <div key={grp.family} className="palette-group-box">
                    <div className="nav-group-label" style={{ padding: '0 0 8px' }}>{grp.family}</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                      {grp.items.map((item) => {
                        const hex = colorForKey(item.key);
                        return (
                          <label key={item.key} className="color-picker-row">
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                              <span className="color-swatch-input-wrap" style={{ background: hex }}>
                                <input
                                  type="color"
                                  value={hex}
                                  onChange={(e) => setCustomColor(item.key, e.target.value)}
                                  aria-label={`Color for ${item.label}`}
                                />
                              </span>
                              <span style={{ fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {item.label}
                              </span>
                            </span>
                            <span className="tabular" style={{ fontSize: 11, color: 'var(--text-3)', fontFamily: 'ui-monospace, SFMono-Regular, monospace' }}>
                              {hex}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </>
        )}

        {/* 3. INTERACTION */}
        {section === 'interaction' && (
          <>
            <div className="settings-panel-header">
              <h1 className="settings-panel-title">Interaction</h1>
            </div>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Hover-to-Trigger</div>

              <div className="setting-row">
                <div>
                  <div className="setting-label">Enable Hover-to-Trigger</div>
                  <div className="setting-desc">
                    Pause your pointer over any tab, period pill, sidebar filter, or chart mode to switch without clicking
                  </div>
                </div>
                <ToggleSwitch
                  label="Enable Hover-to-Trigger"
                  checked={settings.hoverEnabled}
                  onChange={(v) => updateSettings({ hoverEnabled: v })}
                />
              </div>

              <div className="setting-row">
                <div>
                  <div className="setting-label">Auto-Open Dropdowns on Hover</div>
                  <div className="setting-desc">
                    Pop open the Devices and Tools dropdown menus immediately on mouse hover
                  </div>
                </div>
                <ToggleSwitch
                  label="Auto-Open Dropdowns on Hover"
                  checked={settings.dropdownHoverOpen}
                  onChange={(v) => updateSettings({ dropdownHoverOpen: v })}
                />
              </div>

              <div className="setting-row" style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 10, borderBottom: 'none', paddingBottom: 0 }}>
                <div style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <div>
                    <div className="setting-label">Hover Trigger Delay</div>
                    <div className="setting-desc">
                      How long to hold the cursor before triggering an action (fast passing-through never fires)
                    </div>
                  </div>
                  <span className="pill tabular" style={{ fontSize: 12, fontWeight: 650, color: 'var(--text)' }}>
                    {(settings.hoverDelayMs / 1000).toFixed(2)}s ({settings.hoverDelayMs}ms)
                  </span>
                </div>

                <div style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <input
                    type="range"
                    min={100}
                    max={800}
                    step={50}
                    value={settings.hoverDelayMs}
                    disabled={!settings.hoverEnabled}
                    onChange={(e) => updateSettings({ hoverDelayMs: Number(e.target.value) })}
                    className="range-slider"
                    aria-label="Hover trigger delay in milliseconds"
                  />
                  <div className="seg">
                    {[
                      { label: 'Fast · 0.15s', ms: 150 },
                      { label: 'Balanced · 0.30s', ms: 300 },
                      { label: 'Relaxed · 0.50s', ms: 500 },
                    ].map((p) => (
                      <button
                        key={p.ms}
                        type="button"
                        className={settings.hoverDelayMs === p.ms ? 'active' : ''}
                        disabled={!settings.hoverEnabled}
                        onClick={() => updateSettings({ hoverDelayMs: p.ms })}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Interactive Example Test Box */}
              <div className="test-sandbox">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Sparkles size={13.5} color="var(--accent)" />
                    <span style={{ fontWeight: 600, fontSize: 12 }}>Live Hover Sandbox</span>
                  </div>
                  <span className="pill tabular" style={{ fontSize: 11 }}>
                    Tab: {demoTab} · Button fired {demoCount}× ({demoLastTime})
                  </span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div className="seg">
                    {(['Alpha', 'Beta', 'Gamma', 'Delta'] as const).map((item) => (
                      <HoverButton key={item} active={demoTab === item} onTrigger={() => setDemoTab(item)}>
                        {item}
                      </HoverButton>
                    ))}
                  </div>

                  <HoverButton
                    className={`ctrl-btn example-hover-btn ${pulse ? 'example-fired' : ''}`}
                    active={false}
                    onTrigger={fireExample}
                  >
                    <Zap size={12.5} color="var(--accent)" />
                    <span>Example Hover Button ({(settings.hoverDelayMs / 1000).toFixed(2)}s)</span>
                  </HoverButton>
                </div>
              </div>
            </section>
          </>
        )}

        {/* 4. SYNC & HUB */}
        {section === 'hub' && (
          <>
            <div className="settings-panel-header">
              <h1 className="settings-panel-title">Sync & Hub</h1>
              {cfg?.hub.status === 'connected' ? (
                <span className="pill tabular" style={{ fontSize: 11, gap: 5 }}>
                  <span className="status-dot" style={{ background: hubDotColor }} />
                  {cfg.hub.hubName || 'Hub Connected'}
                </span>
              ) : cfg?.hub.status === 'revoked' ? (
                <span className="pill" style={{ fontSize: 11, gap: 5, color: 'var(--negative)' }}>
                  <span className="status-dot" style={{ background: '#ef4444' }} />
                  Disconnected by Hub
                </span>
              ) : (
                <span className="pill" style={{ fontSize: 11, gap: 5 }}>
                  <span className="status-dot" style={{ background: '#71717a' }} />
                  Local Only
                </span>
              )}
            </div>

            {(cfgNotice || cfgErr) && (
              <div
                className="palette-group-box"
                style={{
                  fontSize: 12,
                  color: cfgErr ? 'var(--negative)' : 'var(--text-2)',
                  borderColor: cfgErr ? 'rgba(239,68,68,0.4)' : 'rgba(16,185,129,0.32)',
                }}
              >
                {cfgErr || cfgNotice}
              </div>
            )}

            {cfg?.hub.status === 'revoked' && (
              <div
                className="palette-group-box"
                style={{
                  borderColor: 'rgba(239,68,68,0.45)',
                  background: 'rgba(239,68,68,0.08)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 9,
                  fontSize: 12,
                  color: 'var(--text)',
                }}
              >
                <AlertTriangle size={15} color="#ef4444" style={{ flexShrink: 0 }} />
                <span>
                  <strong>{cfg.hub.revokedReason || 'This device was disconnected by the Hub administrator.'}</strong>{' '}
                  Paste a new invite string below to reconnect, or continue in Local Only mode.
                </span>
              </div>
            )}

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Device Identity & Privacy</div>

              <div className="setting-row">
                <div>
                  <div className="setting-label">This Device Name</div>
                  <div className="setting-desc">
                    Display name across charts · ID <code>{cfg?.deviceId || '—'}</code>
                  </div>
                </div>
                <input
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  placeholder="e.g. MacBook Pro"
                  style={{
                    width: 220,
                    padding: '6px 10px',
                    borderRadius: 7,
                    border: '1px solid var(--border)',
                    background: 'var(--surface-2)',
                    color: 'var(--text)',
                    fontSize: 12.5,
                    outline: 'none',
                  }}
                />
              </div>

              <div className="setting-row" style={{ borderBottom: 'none', paddingBottom: 0 }}>
                <div>
                  <div className="setting-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Shield size={13} color="var(--accent)" />
                    <span>Share Session Titles with Family Hub</span>
                  </div>
                  <div className="setting-desc">
                    Turn off to anonymize session titles as “Private Session” on the Hub while still sharing models, tokens, cost & projects
                  </div>
                </div>
                <ToggleSwitch label="Share Session Titles with Family Hub" checked={shareTitles} onChange={setShareTitles} />
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12 }}>
                <button
                  type="button"
                  className="ctrl-btn btn-accent-soft"
                  disabled={savingCfg}
                  onClick={() => void handleSaveDeviceAndPrivacy()}
                >
                  <Check size={13} />
                  <span>{savingCfg ? 'Saving…' : 'Save & Sync'}</span>
                </button>
              </div>
            </section>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Family Tailscale Hub</div>

              {cfg?.hub.status === 'connected' ? (
                <>
                  <div className="setting-row" style={{ paddingTop: 2 }}>
                    <div>
                      <div className="setting-label">Connected Hub</div>
                      <div className="setting-desc tabular">
                        <code>{cfg.hub.url}</code> · Authenticated with dedicated per-device token
                      </div>
                    </div>
                    <a
                      href={`${cfg.hub.url}/admin`}
                      target="_blank"
                      rel="noreferrer"
                      className="ctrl-btn"
                      style={{ textDecoration: 'none' }}
                      title="Open Hub Admin Console to generate invites or manage devices"
                    >
                      <ExternalLink size={12} />
                      <span>Hub Admin</span>
                    </a>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                    <button type="button" className="ctrl-btn" disabled={testingHub} onClick={() => void handleTestHub()}>
                      <RefreshCw size={12.5} className={testingHub ? 'spin' : ''} />
                      <span>{testingHub ? 'Testing…' : 'Test Hub'}</span>
                    </button>
                    <button
                      type="button"
                      className="ctrl-btn"
                      style={{ marginLeft: 'auto', borderColor: 'rgba(239,68,68,0.35)', color: '#fca5a5' }}
                      onClick={() => {
                        setConfirmDisconnect((v) => !v);
                        setDisconnectOfflineErr(null);
                      }}
                    >
                      <LogOut size={12.5} />
                      <span>Disconnect</span>
                    </button>
                  </div>

                  {confirmDisconnect && (
                    <div
                      className="palette-group-box"
                      style={{
                        marginTop: 10,
                        borderColor: 'rgba(239,68,68,0.35)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 600 }}>Disconnect this device from {cfg.hub.hubName || 'Family Hub'}?</div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--text-2)', cursor: 'pointer' }}>
                        <input type="checkbox" checked={purgeHubData} onChange={(e) => setPurgeHubData(e.target.checked)} />
                        <span>Also delete this device’s uploaded history from the Hub</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--text-2)', cursor: 'pointer' }}>
                        <input type="checkbox" checked={purgeLocalRemoteData} onChange={(e) => setPurgeLocalRemoteData(e.target.checked)} />
                        <span>Also remove other family devices’ cached records from this computer</span>
                      </label>
                      {disconnectOfflineErr && (
                        <div style={{ fontSize: 11.5, color: 'var(--negative)' }}>{disconnectOfflineErr}</div>
                      )}
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
                        <button
                          type="button"
                          className="ctrl-btn"
                          style={{ borderColor: 'rgba(239,68,68,0.5)', background: 'rgba(239,68,68,0.14)', color: '#fca5a5' }}
                          disabled={disconnecting}
                          onClick={() => void handleDisconnectHub(false)}
                        >
                          <LogOut size={12} />
                          <span>{disconnecting ? 'Disconnecting…' : disconnectOfflineErr ? 'Retry Hub Purge' : 'Confirm Disconnect'}</span>
                        </button>
                        {disconnectOfflineErr && (
                          <button
                            type="button"
                            className="ctrl-btn"
                            disabled={disconnecting}
                            onClick={() => void handleDisconnectHub(true)}
                          >
                            <span>Disconnect Locally Anyway</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="ctrl-btn"
                          onClick={() => {
                            setConfirmDisconnect(false);
                            setDisconnectOfflineErr(null);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="setting-row" style={{ borderBottom: 'none', padding: 0 }}>
                  <div style={{ width: '100%' }}>
                    <div className="setting-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <KeyRound size={13} color="var(--accent)" />
                      <span>Join a Family Tailscale Hub</span>
                    </div>
                    <div className="setting-desc" style={{ marginBottom: 8 }}>
                      Paste the single <code>tb-invite://...</code> string generated by your Hub Admin to pair automatically
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        type="text"
                        value={inviteString}
                        onChange={(e) => setInviteString(e.target.value)}
                        placeholder="tb-invite://..."
                        style={{
                          flex: 1,
                          minWidth: 240,
                          padding: '7px 10px',
                          borderRadius: 7,
                          border: '1px solid var(--border)',
                          background: 'var(--surface-2)',
                          color: 'var(--text)',
                          fontSize: 12,
                          fontFamily: 'ui-monospace, SFMono-Regular, monospace',
                          outline: 'none',
                        }}
                      />
                      <button
                        type="button"
                        className="ctrl-btn btn-accent-soft"
                        disabled={joiningHub || !inviteString.trim()}
                        onClick={() => void handleJoinHub()}
                      >
                        <KeyRound size={12.5} />
                        <span>{joiningHub ? 'Joining…' : 'Join Hub'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {hubTest && (
                <div
                  className="palette-group-box tabular"
                  style={{
                    marginTop: 10,
                    fontSize: 11.5,
                    borderColor: hubTest.ok ? 'rgba(16,185,129,0.35)' : 'rgba(239,68,68,0.4)',
                  }}
                >
                  {hubTest.ok ? (
                    <span>
                      Connected to <strong>{hubTest.hubName || hubTest.hubDevice}</strong> ({hubTest.latencyMs}ms) ·{' '}
                      {fmtInt(hubTest.totalCalls || 0)} calls across {(hubTest.devices || []).filter((d) => d.status !== 'revoked' && d.status !== 'left').length} active devices:{' '}
                      {(hubTest.devices || [])
                        .filter((d) => d.status === 'active' || d.calls > 0)
                        .map((d) => `${d.deviceName || d.device} (${fmtInt(d.calls)})`)
                        .join(', ')}
                    </span>
                  ) : (
                    <span style={{ color: 'var(--negative)' }}>Hub test failed: {hubTest.error}</span>
                  )}
                </div>
              )}
            </section>
          </>
        )}

        {/* 5. QUOTAS */}
        {section === 'quotas' && (
          <>
            <div className="settings-panel-header">
              <h1 className="settings-panel-title">Quotas</h1>
              <button
                type="button"
                className="ctrl-btn"
                disabled={refreshingQuota}
                onClick={() => void handleRefreshQuota()}
              >
                <RefreshCw size={12.5} className={refreshingQuota ? 'spin' : ''} />
                <span>{refreshingQuota ? 'Checking…' : 'Refresh Quota'}</span>
              </button>
            </div>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Live Plan Limits</div>

              {(quotaData?.providers || []).length > 0 ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
                  {(quotaData?.providers || []).map((p) => {
                    const fallbackHint = p.provider === 'codex' ? 'codex login' : '~/.local/bin/agy login';
                    const cmd = p.installHint || fallbackHint;
                    const copyId = `${p.provider}:${cmd}`;
                    return (
                      <div key={p.provider} className="palette-group-box" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                            <span
                              className="status-dot"
                              style={{ background: p.status === 'connected' ? '#10b981' : '#71717a' }}
                            />
                            <span style={{ fontWeight: 650, fontSize: 13 }}>{p.label}</span>
                            {p.planLabel && <span className="pill">{p.planLabel}</span>}
                          </div>
                          <span style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                            {sourceBadgeLabel(p.sourceKind)}
                            {p.stale ? ' · cached' : ''}
                          </span>
                        </div>

                        {p.status === 'connected' && p.windows.length > 0 ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} className="tabular">
                            {p.windows.map((w) => {
                              const col = quotaBarColor(w.remainingPct);
                              const cd = fmtResetCountdown(w.resetsAtMs);
                              return (
                                <div key={w.bucketId || w.label}>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                                    <span style={{ color: 'var(--text-2)' }}>{w.label}</span>
                                    <span>
                                      <strong style={{ color: col }}>{w.remainingPct.toFixed(1)}% remaining</strong>
                                      {cd && <span style={{ color: 'var(--text-3)', marginLeft: 8 }}>Resets in {cd}</span>}
                                    </span>
                                  </div>
                                  <div style={{ height: 6, borderRadius: 999, background: 'var(--surface)', overflow: 'hidden' }}>
                                    <div
                                      style={{
                                        height: '100%',
                                        width: `${w.remainingPct <= 0 ? 0 : Math.max(2, Math.min(100, w.remainingPct))}%`,
                                        background: col,
                                        borderRadius: 999,
                                      }}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                            {typeof p.creditsBalance === 'number' && p.creditsBalance > 0 && (
                              <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                                Extra Credits Balance: <strong>{p.creditsBalance.toLocaleString('en-US', { maximumFractionDigits: 2 })}</strong>
                              </div>
                            )}
                          </div>
                        ) : (
                          <div style={{ fontSize: 11.5, color: 'var(--text-3)', lineHeight: 1.45 }}>
                            {p.status === 'cli_not_installed' || p.status === 'not_logged_in' ? (
                              <>
                                <div>
                                  {p.provider === 'codex'
                                    ? 'Codex CLI is installed — run once to sign in, then click Refresh Quota:'
                                    : p.status === 'cli_not_installed'
                                      ? 'Install the official Antigravity CLI to enable 0-token 5h & Weekly quota tracking:'
                                      : 'Antigravity CLI is installed — run once to sign in, then click Refresh Quota:'}
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                                  <code
                                    style={{
                                      flex: 1,
                                      fontSize: 10.5,
                                      padding: '5px 7px',
                                      borderRadius: 6,
                                      background: 'var(--surface)',
                                      border: '1px solid var(--border)',
                                      whiteSpace: 'pre-wrap',
                                      wordBreak: 'break-all',
                                    }}
                                  >
                                    {cmd}
                                  </code>
                                  <button
                                    type="button"
                                    className="ctrl-btn"
                                    style={{ padding: '4px 8px', flexShrink: 0 }}
                                    onClick={() => {
                                      navigator.clipboard?.writeText(cmd).catch(() => {});
                                      setCopiedKey(copyId);
                                      window.setTimeout(() => setCopiedKey(null), 1600);
                                    }}
                                  >
                                    {copiedKey === copyId ? <Check size={11.5} color="var(--positive)" /> : <Copy size={11.5} />}
                                  </button>
                                </div>
                              </>
                            ) : (
                              <span>No quota data observed yet.</span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: 'var(--text-3)' }}>
                  No quota providers enabled. Turn on Codex or Antigravity below to track live plan limits.
                </div>
              )}
            </section>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Quota Providers</div>

              <div className="setting-row">
                <div>
                  <div className="setting-label">Codex Quota</div>
                  <div className="setting-desc">
                    Queries live cross-device quota via official <code>codex app-server</code> RPC (0 tokens), with local session log fallback
                  </div>
                </div>
                <ToggleSwitch
                  label="Enable Codex Quota"
                  checked={cfg?.quota.enableCodex ?? true}
                  disabled={savingQuotaCfg}
                  onChange={(v) => void handleToggleQuotaProvider({ enableCodex: v })}
                />
              </div>

              <div className="setting-row" style={{ borderBottom: 'none', paddingBottom: 0 }}>
                <div>
                  <div className="setting-label">Antigravity Quota</div>
                  <div className="setting-desc">
                    Queries live 5-hour & weekly buckets via official <code>agy usage --json</code> CLI (0 tokens)
                  </div>
                </div>
                <ToggleSwitch
                  label="Enable Antigravity Quota"
                  checked={cfg?.quota.enableAntigravityCli ?? true}
                  disabled={savingQuotaCfg}
                  onChange={(v) => void handleToggleQuotaProvider({ enableAntigravityCli: v })}
                />
              </div>
            </section>
          </>
        )}

        {/* 6. DATA & PRICING */}
        {section === 'data' && (
          <>
            <div className="settings-panel-header">
              <h1 className="settings-panel-title">Data & Pricing</h1>
            </div>

            <section className="card" style={{ padding: '16px 18px' }}>
              <div className="settings-card-subhead">Local Index & Catalog</div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, marginBottom: 14 }}>
                <div className="palette-group-box">
                  <div className="nav-group-label" style={{ padding: '0 0 4px' }}>Indexed Calls</div>
                  <div className="tabular" style={{ fontSize: 16, fontWeight: 650 }}>
                    {meta?.span?.totalCalls ? fmtInt(meta.span.totalCalls) : '—'}
                  </div>
                  <div className="tabular" style={{ fontSize: 11, color: 'var(--text-3)' }}>
                    {meta?.span?.minDate || '—'} → {meta?.span?.maxDate || '—'}
                  </div>
                </div>
                <div className="palette-group-box">
                  <div className="nav-group-label" style={{ padding: '0 0 4px' }}>LiteLLM Catalog</div>
                  <div className="tabular" style={{ fontSize: 16, fontWeight: 650 }}>
                    {meta?.pricing?.modelsCount ? `${fmtInt(meta.pricing.modelsCount)} models` : '—'}
                  </div>
                  <div className="tabular" style={{ fontSize: 11, color: 'var(--text-3)' }}>
                    Snapshot {meta?.pricing?.effectiveDate || '—'}
                  </div>
                </div>
                <div className="palette-group-box">
                  <div className="nav-group-label" style={{ padding: '0 0 4px' }}>Connected Hosts</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 2 }}>
                    {Object.entries(meta?.lastSync?.devices || {}).map(([name, info]) => (
                      <span key={name} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                        <span className="status-dot" style={{ background: info.ok ? '#10b981' : '#ef4444' }} />
                        <span style={{ fontWeight: 550 }}>{name}</span>
                        {info.source === 'hub' ? (
                          <span style={{ color: 'var(--text-3)', fontSize: 11 }}>
                            via Hub{info.os ? ` · ${info.os}` : ''}
                          </span>
                        ) : (info.scannedFiles ?? 0) > 0 ? (
                          <span style={{ color: 'var(--text-3)', fontSize: 11 }}>{info.scannedFiles} files</span>
                        ) : null}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card-subhead" style={{ marginTop: 6 }}>Actions</div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="ctrl-btn" disabled={syncing} onClick={() => onSync()}>
                  <RefreshCw size={12.5} className={syncing ? 'spin' : ''} />
                  <span>{syncing ? 'Syncing…' : 'Incremental Sync'}</span>
                </button>
                <button type="button" className="ctrl-btn" disabled={syncing} onClick={() => onSync({ force: true })}>
                  <RotateCcw size={12.5} />
                  <span>Full Re-sync</span>
                </button>
                <button type="button" className="ctrl-btn" disabled={syncing} onClick={() => onSync({ refreshPricing: true })}>
                  <RefreshCw size={12.5} />
                  <span>Refresh LiteLLM Rates</span>
                </button>
                <button type="button" className="ctrl-btn" onClick={onOpenPricing}>
                  <Tag size={12.5} />
                  <span>Inspect Rates Table</span>
                </button>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
};
