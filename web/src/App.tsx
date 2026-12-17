import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchDashboard,
  fetchFlow,
  fetchHeatmap,
  fetchMeta,
  triggerSync,
  type DashboardResponse,
  type FlowMode,
  type FlowResponse,
  type GroupBy,
  type HeatmapResponse,
  type MetaResponse,
  type Metric,
  type Period,
  type SyncOutcome,
} from './api';
import { SettingsProvider, useSettings } from './settings';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Sidebar, type AppTab } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { KpiStrip } from './components/KpiStrip';
import { MainTrendChart } from './components/MainTrendChart';
import { CostFlowSankey } from './components/CostFlowSankey';
import { ActivityHeatmap } from './components/ActivityHeatmap';
import { ModelRankings } from './components/ModelRankings';
import { BreakdownPanels } from './components/BreakdownPanels';
import { SessionsView } from './components/SessionsView';
import { SettingsView } from './components/SettingsView';
import { PricingModal } from './components/PricingModal';

function defaultDateOffset(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseHashRoute(rawHash: string): { tab: AppTab; sessionId: string | null } {
  const h = (rawHash || '').replace(/^#/, '');
  if (h.startsWith('session/')) {
    const encoded = h.slice('session/'.length);
    if (encoded) {
      try {
        return { tab: 'sessions', sessionId: decodeURIComponent(encoded) };
      } catch {
        return { tab: 'sessions', sessionId: encoded };
      }
    }
  }
  if (h === 'sessions') return { tab: 'sessions', sessionId: null };
  if (h === 'settings') return { tab: 'settings', sessionId: null };
  return { tab: 'overview', sessionId: null };
}

const AppContent: React.FC = () => {
  const { settings, paletteVersion } = useSettings();

  const [isNativeMac] = useState<boolean>(() => {
    try {
      return new URLSearchParams(window.location.search).get('native') === '1';
    } catch {
      return false;
    }
  });

  const [dark, setDark] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('tokenboard-theme');
      if (saved === 'light') return false;
      if (saved === 'dark') return true;
    } catch {}
    return true;
  });

  const initialRoute = parseHashRoute(window.location.hash);
  const [activeTab, setActiveTab] = useState<AppTab>(initialRoute.tab);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialRoute.sessionId);
  const [sessionReturnTab, setSessionReturnTab] = useState<AppTab>('sessions');
  const [syncNonce, setSyncNonce] = useState<number>(0);
  const dashSeqRef = useRef<number>(0);
  const flowSeqRef = useRef<number>(0);
  const heatmapSeqRef = useRef<number>(0);
  const metaSeqRef = useRef<number>(0);

  const [period, setPeriod] = useState<Period>(() => settings.defaultPeriod);
  const [from, setFrom] = useState<string>(() => defaultDateOffset(-29));
  const [to, setTo] = useState<string>(() => defaultDateOffset(0));
  const [device, setDevice] = useState<string>('all');
  const [tool, setTool] = useState<string>('all');
  const [groupBy, setGroupBy] = useState<GroupBy>('model');
  const [flowMode, setFlowMode] = useState<FlowMode>('breakdown');
  const [metric, setMetric] = useState<Metric>(() => settings.defaultMetric);

  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [dash, setDash] = useState<DashboardResponse | null>(null);
  const [flow, setFlow] = useState<FlowResponse | null>(null);
  const [heatmap, setHeatmap] = useState<HeatmapResponse | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pricingOpen, setPricingOpen] = useState(false);
  const [highlightModel, setHighlightModel] = useState<string | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.classList.toggle('native-macos', isNativeMac);
    try {
      localStorage.setItem('tokenboard-theme', dark ? 'dark' : 'light');
    } catch {}
    const wk = (window as unknown as { webkit?: { messageHandlers?: { themeChanged?: { postMessage: (v: string) => void } } } }).webkit;
    wk?.messageHandlers?.themeChanged?.postMessage(dark ? 'dark' : 'light');
  }, [dark, isNativeMac]);

  const syncUrlHash = useCallback((tab: AppTab, sessionId: string | null) => {
    const nextHash =
      tab === 'sessions' && sessionId
        ? `#session/${encodeURIComponent(sessionId)}`
        : `#${tab}`;
    if (window.location.hash !== nextHash) {
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
      } catch {}
    }
  }, []);

  useEffect(() => {
    syncUrlHash(activeTab, selectedSessionId);
  }, [activeTab, selectedSessionId, syncUrlHash]);

  useEffect(() => {
    const applyRoute = (tab: AppTab, sessionId: string | null = null) => {
      if (sessionId) {
        setSessionReturnTab('overview');
        setActiveTab('sessions');
        setSelectedSessionId(sessionId);
      } else {
        setActiveTab(tab);
        setSelectedSessionId(null);
      }
      mainScrollRef.current?.scrollTo({ top: 0, behavior: 'auto' });
    };

    const onHash = () => {
      const r = parseHashRoute(window.location.hash);
      applyRoute(r.tab, r.sessionId);
    };
    window.addEventListener('hashchange', onHash);

    // Deterministic native macOS navigation hook (never no-ops even if URL hash matches)
    (window as unknown as { __tbNavigate?: (target: string, sessionId?: string | null) => void }).__tbNavigate = (
      target: string,
      sessionId?: string | null
    ) => {
      if (target === 'session' && sessionId) {
        applyRoute('sessions', sessionId);
      } else if (target === 'sessions') {
        applyRoute('sessions', null);
      } else if (target === 'settings') {
        applyRoute('settings', null);
      } else {
        applyRoute('overview', null);
      }
    };

    (window as unknown as { __tbRefreshData?: () => void }).__tbRefreshData = () => {
      setSyncNonce((n) => n + 1);
    };

    return () => {
      window.removeEventListener('hashchange', onHash);
      delete (window as unknown as { __tbNavigate?: unknown }).__tbNavigate;
      delete (window as unknown as { __tbRefreshData?: unknown }).__tbRefreshData;
    };
  }, []);

  // 1. Metadata: fetch on mount and after sync only (independent of filters/tab)
  const loadMeta = useCallback(async () => {
    const seq = ++metaSeqRef.current;
    try {
      const m = await fetchMeta();
      if (seq !== metaSeqRef.current) return;
      setMeta(m);
      setDevice((cur) => (cur !== 'all' && !m.devices.includes(cur) ? 'all' : cur));
    } catch (e) {
      if (seq !== metaSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta, syncNonce]);

  // 2. Overview Dashboard: fetch ONLY while activeTab === 'overview'
  useEffect(() => {
    if (activeTab !== 'overview') return;
    const seq = ++dashSeqRef.current;
    setError(null);
    fetchDashboard({ period, from, to, device, tool, groupBy, metric })
      .then((d) => {
        if (seq !== dashSeqRef.current) return;
        setDash(d);
      })
      .catch((e) => {
        if (seq !== dashSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      });
  }, [activeTab, period, from, to, device, tool, groupBy, metric, syncNonce]);

  // 3. Cost/Token Flow Sankey: fetch ONLY while activeTab === 'overview' (independent of groupBy!)
  useEffect(() => {
    if (activeTab !== 'overview') return;
    const seq = ++flowSeqRef.current;
    fetchFlow({ period, from, to, device, tool, metric, mode: flowMode })
      .then((f) => {
        if (seq !== flowSeqRef.current) return;
        setFlow(f);
      })
      .catch((e) => {
        if (seq !== flowSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      });
  }, [activeTab, period, from, to, device, tool, metric, flowMode, syncNonce]);

  // 4. 12-Month Heatmap: fetch ONLY while activeTab === 'overview' & only when device/tool/sync changes!
  useEffect(() => {
    if (activeTab !== 'overview') return;
    const seq = ++heatmapSeqRef.current;
    fetchHeatmap({ device, tool })
      .then((h) => {
        if (seq !== heatmapSeqRef.current) return;
        setHeatmap(h);
      })
      .catch((e) => {
        if (seq !== heatmapSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      });
  }, [activeTab, device, tool, syncNonce]);

  const handleSync = async (opts?: { force?: boolean; refreshPricing?: boolean }): Promise<SyncOutcome> => {
    setSyncing(true);
    try {
      const res = await triggerSync(opts);
      setSyncNonce((n) => n + 1);
      if (res?.skipped) return { ok: false, skipped: true };
      if (res?.hub && res.hub.ok === false) {
        return { ok: false, hubError: res.hub.error || 'Hub sync failed' };
      }
      const failedDevice = Object.values(res?.devices || {}).find((d) => d && d.ok === false);
      if (failedDevice) {
        return { ok: false, error: failedDevice.error || 'Local sync failed' };
      }
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      return { ok: false, error: msg };
    } finally {
      setSyncing(false);
    }
  };

  const scrollMainToTop = () => {
    mainScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openSessionFromOverview = (sessionId: string) => {
    setSessionReturnTab('overview');
    setActiveTab('sessions');
    setSelectedSessionId(sessionId);
    scrollMainToTop();
  };

  const handleTabChange = (tab: AppTab) => {
    setActiveTab(tab);
    setSelectedSessionId(null);
    scrollMainToTop();
  };

  const handleSessionSelect = (id: string | null) => {
    if (id === null) {
      setSelectedSessionId(null);
      if (sessionReturnTab === 'overview') {
        setActiveTab('overview');
        setSessionReturnTab('sessions');
      }
    } else {
      setSessionReturnTab('sessions');
      setSelectedSessionId(id);
      scrollMainToTop();
    }
  };

  const rangeLabel = dash
    ? `${dash.range.start} → ${dash.range.end} (${dash.range.spanDays}d)`
    : 'Loading…';

  const hideTopFilterBar =
    activeTab === 'settings' || (activeTab === 'sessions' && Boolean(selectedSessionId));

  return (
    <div className="app-layout">
      <Sidebar
        meta={meta}
        activeTab={activeTab}
        device={device}
        tool={tool}
        dark={dark}
        syncing={syncing}
        isNativeMac={isNativeMac}
        onTab={handleTabChange}
        onDevice={setDevice}
        onTool={setTool}
        onToggleTheme={() => setDark((d) => !d)}
        onSync={() => void handleSync()}
        onOpenPricing={() => {
          setHighlightModel(null);
          setPricingOpen(true);
        }}
      />

      <div ref={mainScrollRef} className="main-pane">
        <TopBar
          meta={meta}
          period={period}
          from={from}
          to={to}
          device={device}
          tool={tool}
          metric={metric}
          hideFilterBar={hideTopFilterBar}
          onPeriod={setPeriod}
          onFrom={setFrom}
          onTo={setTo}
          onDevice={setDevice}
          onTool={setTool}
          onMetric={setMetric}
        />

        <main className="main-content">
          {error && (
            <div
              className="card"
              style={{
                padding: '10px 14px',
                marginBottom: 14,
                borderColor: 'var(--negative)',
                color: 'var(--negative)',
                fontSize: 12.5,
              }}
            >
              Error loading data: {error}
            </div>
          )}

          {activeTab === 'settings' ? (
            <ErrorBoundary label="Settings">
              <SettingsView
                meta={meta}
                dark={dark}
                syncing={syncing}
                onToggleTheme={() => setDark((d) => !d)}
                onSync={(opts) => handleSync(opts)}
                onOpenPricing={() => {
                  setHighlightModel(null);
                  setPricingOpen(true);
                }}
                onApplyDefaultPeriod={setPeriod}
                onApplyDefaultMetric={setMetric}
                onRefreshMeta={() => void loadMeta()}
              />
            </ErrorBoundary>
          ) : activeTab === 'sessions' ? (
            <ErrorBoundary label="Sessions">
              <SessionsView
                period={period}
                from={from}
                to={to}
                device={device}
                tool={tool}
                metric={metric}
                dark={dark}
                syncNonce={syncNonce}
                selectedSessionId={selectedSessionId}
                backLabel={sessionReturnTab === 'overview' ? 'Back to Overview' : 'Back to Sessions'}
                onSelectSession={handleSessionSelect}
              />
            </ErrorBoundary>
          ) : dash ? (
            <>
              <KpiStrip kpi={dash.kpi} />

              <ErrorBoundary label="Trend Chart">
                <MainTrendChart
                  data={dash.series}
                  rangeLabel={rangeLabel}
                  metric={metric}
                  groupBy={groupBy}
                  dark={dark}
                  paletteVersion={paletteVersion}
                  onGroupBy={setGroupBy}
                />
              </ErrorBoundary>

              <ErrorBoundary label="Cost Flow">
                <CostFlowSankey
                  data={flow}
                  metric={metric}
                  mode={flowMode}
                  dark={dark}
                  paletteVersion={paletteVersion}
                  onMode={setFlowMode}
                />
              </ErrorBoundary>

              <ErrorBoundary label="Token Activity">
                <ActivityHeatmap data={heatmap} metric={metric} dark={dark} />
              </ErrorBoundary>

              <ErrorBoundary label="Top Models">
                <ModelRankings
                  key={paletteVersion}
                  models={dash.models}
                  metric={metric}
                  dark={dark}
                  onInspectModel={(model) => {
                    setHighlightModel(model);
                    setPricingOpen(true);
                  }}
                />
              </ErrorBoundary>

              <ErrorBoundary label="Breakdown">
                <BreakdownPanels
                  key={paletteVersion}
                  devices={dash.devices}
                  tools={dash.tools}
                  projects={dash.projects}
                  sessions={dash.sessions}
                  metric={metric}
                  onSelectSession={openSessionFromOverview}
                />
              </ErrorBoundary>
            </>
          ) : (
            <div className="card" style={{ padding: 48, textAlign: 'center', color: 'var(--text-3)' }}>
              Loading TokenBoard analytics…
            </div>
          )}
        </main>
      </div>

      <PricingModal
        open={pricingOpen}
        highlightModel={highlightModel}
        onClose={() => setPricingOpen(false)}
        onRefreshed={() => setSyncNonce((n) => n + 1)}
      />
    </div>
  );
};

export const App: React.FC = () => (
  <ErrorBoundary label="TokenBoard">
    <SettingsProvider>
      <AppContent />
    </SettingsProvider>
  </ErrorBoundary>
);
