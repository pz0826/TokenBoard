export type Period = 'today' | '7d' | '30d' | '90d' | 'all' | 'custom';
export type Metric = 'cost' | 'tokens';
export type GroupBy = 'model' | 'tool' | 'device' | 'project';

export interface QuotaWindow {
  bucketId?: string;
  label: string;
  usedPct: number;
  remainingPct: number;
  resetsAtMs: number | null;
}

export interface QuotaProvider {
  provider: 'codex' | 'antigravity' | string;
  label: string;
  status: 'connected' | 'cli_not_installed' | 'not_logged_in' | 'unavailable';
  planLabel: string | null;
  windows: QuotaWindow[];
  creditsBalance?: number | null;
  observedAtMs?: number | null;
  sourceDevice?: string;
  sourceKind?: string;
  installHint?: string;
  stale?: boolean;
  lastError?: string;
}

export interface QuotaSnapshot {
  updatedAt: number | null;
  providers: QuotaProvider[];
}

export interface AppConfigResponse {
  deviceId: string;
  deviceName: string;
  os?: string;
  hub: {
    enabled: boolean;
    url: string;
    hubId: string;
    hubName: string;
    hasToken: boolean;
    shareTitles: boolean;
    status: 'connected' | 'revoked' | 'disconnected';
    revokedReason: string;
  };
  sshRemotes: Array<{ sshHost: string; deviceName: string }>;
  quota: {
    enableCodex: boolean;
    enableAntigravityCli: boolean;
  };
  configPath: string;
  dataDir: string;
  hostname: string;
}

export interface HubTestResponse {
  ok: boolean;
  code?: string;
  latencyMs?: number;
  hubId?: string;
  hubName?: string;
  hubDevice?: string;
  totalCalls?: number;
  pricingDate?: string;
  devices?: Array<{ deviceId?: string; device: string; deviceName?: string; os?: string; status?: string; calls: number; lastSeenAt?: number; shareTitles?: boolean }>;
  error?: string;
}

export interface MetaResponse {
  devices: string[];
  tools: Array<{ id: string; label: string }>;
  span: { minDate: string | null; maxDate: string | null; totalCalls: number };
  pricing: { effectiveDate: string | null; fetchedAt: number | null; source: string; modelsCount: number };
  quotas?: QuotaSnapshot;
  config?: {
    deviceId: string;
    deviceName: string;
    hubEnabled: boolean;
    hubUrl: string;
    hubName: string;
    hubStatus: 'connected' | 'revoked' | 'disconnected';
    revokedReason?: string;
    shareTitles: boolean;
  };
  lastSync: {
    startedAt: number;
    finishedAt: number;
    durationMs: number;
    localDevice?: string;
    hub?: {
      ok: boolean;
      url?: string;
      pushedCalls?: number;
      pulledCalls?: number;
      error?: string;
    } | null;
    devices: Record<
      string,
      { ok: boolean; source?: string; os?: string; newOrUpdatedCalls?: number; scannedFiles?: number; error?: string }
    >;
  } | null;
}

export interface ModelRateTier {
  rateSummary: string;
  calls: number;
  sessions: number;
  inputUncached: number;
  cacheRead: number;
  cacheWrite: number;
  totalInput: number;
  outputVisible: number;
  reasoning: number;
  totalOutput: number;
  totalTokens: number;
  cacheHitPct: number;
  costUsd: number;
  shareCostPct: number;
  shareTokensPct: number;
}

export interface ModelRow {
  model: string;
  displayName: string;
  vendor: string;
  rateSummary: string;
  rateVariants?: number;
  rateTiers?: ModelRateTier[];
  calls: number;
  sessions: number;
  inputUncached: number;
  cacheRead: number;
  cacheWrite: number;
  totalInput: number;
  outputVisible: number;
  reasoning: number;
  totalOutput: number;
  totalTokens: number;
  cacheHitPct: number;
  costUsd: number;
  cacheSavedUsd: number;
  shareCostPct: number;
  shareTokensPct: number;
  deltaCostPct: number | null;
  deltaTokensPct: number | null;
  unpricedCalls: number;
}

export interface ProjectRow {
  project: string;
  devices: string[];
  tools: string[];
  calls: number;
  sessions: number;
  totalTokens: number;
  cacheRead: number;
  cacheHitPct: number;
  costUsd: number;
  shareCostPct: number;
  shareTokensPct: number;
}

export interface SessionRow {
  sessionId: string;
  title: string;
  device: string;
  tool: string;
  toolLabel: string;
  project: string;
  model: string;
  calls: number;
  firstTs: number;
  lastTs: number;
  totalTokens: number;
  cacheHitPct: number;
  costUsd: number;
}

export interface DashboardResponse {
  range: { start: string; end: string; granularity: 'hour' | 'day' | 'week'; spanDays: number };
  kpi: {
    calls: number;
    sessions: number;
    activeDays: number;
    inputUncached: number;
    cacheRead: number;
    cacheWrite: number;
    totalInput: number;
    outputVisible: number;
    reasoning: number;
    totalOutput: number;
    totalTokens: number;
    cacheHitPct: number;
    costUsd: number;
    cacheSavedUsd: number;
    unpricedCalls: number;
    deltaCostPct: number | null;
    deltaTokensPct: number | null;
    dailyAvgCost: number;
    dailyAvgTokens: number;
  };
  series: {
    granularity: 'hour' | 'day' | 'week';
    groupBy: GroupBy;
    groups: Array<{ key: string; label: string; vendor: string }>;
    points: Array<{ bucket: string; values: Record<string, { cost: number; tokens: number; calls: number }> }>;
  };
  models: ModelRow[];
  projects: ProjectRow[];
  sessions: SessionRow[];
  devices: Array<{
    device: string;
    calls: number;
    sessions: number;
    totalTokens: number;
    cacheHitPct: number;
    costUsd: number;
    shareCostPct: number;
    shareTokensPct: number;
  }>;
  tools: Array<{
    tool: string;
    label: string;
    vendor: string;
    calls: number;
    sessions: number;
    totalTokens: number;
    cacheHitPct: number;
    costUsd: number;
    shareCostPct: number;
    shareTokensPct: number;
  }>;
}

export interface HeatmapResponse {
  start: string;
  end: string;
  days: Array<{ date: string; calls: number; tokens: number; cost: number }>;
}

export interface PricingResponse {
  meta: MetaResponse['pricing'];
  models: Array<{
    model: string;
    matchedKey?: string;
    displayName: string;
    vendor: string;
    found: boolean;
    inputPerM?: number;
    cacheReadPerM?: number;
    cacheWritePerM?: number | null;
    outputPerM?: number;
    tier?: { threshold: number; inputPerM: number; cacheReadPerM: number; outputPerM: number } | null;
    effectiveDate?: string;
    source?: string;
  }>;
}

export async function fetchMeta(): Promise<MetaResponse> {
  const res = await fetch('/api/meta');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchDashboard(params: {
  period: Period;
  from?: string;
  to?: string;
  device: string;
  tool: string;
  groupBy: GroupBy;
  metric: Metric;
}): Promise<DashboardResponse> {
  const qs = new URLSearchParams({
    period: params.period,
    device: params.device,
    tool: params.tool,
    groupBy: params.groupBy,
    metric: params.metric,
  });
  if (params.period === 'custom' && params.from && params.to) {
    qs.set('from', params.from);
    qs.set('to', params.to);
  }
  const res = await fetch(`/api/dashboard?${qs}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchHeatmap(params: { device: string; tool: string }): Promise<HeatmapResponse> {
  const qs = new URLSearchParams({ device: params.device, tool: params.tool });
  const res = await fetch(`/api/heatmap?${qs}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchPricing(): Promise<PricingResponse> {
  const res = await fetch('/api/pricing');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export type FlowMode = 'breakdown' | 'project';
export type SessionSort = 'cost' | 'tokens' | 'recent' | 'context' | 'calls';

export interface FlowResponse {
  mode: FlowMode;
  metric: Metric;
  total: number;
  nodes: Array<{ id: string; label: string; column: number; kind: string }>;
  links: Array<{ source: string; target: string; value: number }>;
}

export interface SessionListItem {
  sessionId: string;
  title: string;
  device: string;
  tool: string;
  toolLabel: string;
  project: string;
  models: string[];
  primaryModel: string;
  calls: number;
  firstTs: number;
  lastTs: number;
  durationMs: number;
  inputUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outputVisible: number;
  reasoning: number;
  totalTokens: number;
  peakContext: number;
  cacheHitPct: number;
  costUsd: number;
  cacheSavedUsd: number;
}

export interface SessionsListResponse {
  total: number;
  limit: number;
  offset: number;
  range: { start: string; end: string };
  sessions: SessionListItem[];
}

export interface SessionTurn {
  id: string;
  turn: number;
  tsMs: number;
  dateLocal: string;
  hourLocal: string;
  model: string;
  rawModel: string;
  inputUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outputVisible: number;
  reasoning: number;
  contextTokens: number;
  totalTokens: number;
  cacheHitPct: number;
  costUsd: number;
  cacheSavedUsd: number;
  cumulativeCostUsd: number;
  cumulativeTokens: number;
  rateSummary: string;
  unpriced: boolean;
}

export interface SessionDetailResponse {
  session: {
    sessionId: string;
    title: string;
    device: string;
    tool: string;
    toolLabel: string;
    project: string;
    calls: number;
    firstTs: number;
    lastTs: number;
    durationMs: number;
    inputUncached: number;
    cacheRead: number;
    cacheWrite: number;
    totalInput: number;
    outputVisible: number;
    reasoning: number;
    totalOutput: number;
    totalTokens: number;
    peakContext: number;
    cacheHitPct: number;
    costUsd: number;
    cacheSavedUsd: number;
    primaryModel: string;
  };
  modelMix: Array<{ model: string; calls: number; totalTokens: number; costUsd: number }>;
  calls: SessionTurn[];
}

export async function fetchFlow(params: {
  period: Period;
  from?: string;
  to?: string;
  device: string;
  tool: string;
  metric: Metric;
  mode: FlowMode;
}): Promise<FlowResponse> {
  const qs = new URLSearchParams({
    period: params.period,
    device: params.device,
    tool: params.tool,
    metric: params.metric,
    mode: params.mode,
  });
  if (params.period === 'custom' && params.from && params.to) {
    qs.set('from', params.from);
    qs.set('to', params.to);
  }
  const res = await fetch(`/api/flow?${qs}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchSessions(params: {
  period: Period;
  from?: string;
  to?: string;
  device: string;
  tool: string;
  q?: string;
  sort: SessionSort;
  limit?: number;
  offset?: number;
}): Promise<SessionsListResponse> {
  const qs = new URLSearchParams({
    period: params.period,
    device: params.device,
    tool: params.tool,
    sort: params.sort,
    limit: String(params.limit ?? 100),
    offset: String(params.offset ?? 0),
  });
  if (params.q) qs.set('q', params.q);
  if (params.period === 'custom' && params.from && params.to) {
    qs.set('from', params.from);
    qs.set('to', params.to);
  }
  const res = await fetch(`/api/sessions?${qs}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchSessionDetail(sessionId: string): Promise<SessionDetailResponse> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export interface SyncApiResponse {
  skipped?: boolean;
  reason?: string;
  devices?: Record<string, { ok?: boolean; error?: string }>;
  hub?: { ok?: boolean; error?: string } | null;
}

export interface SyncOutcome {
  ok: boolean;
  skipped?: boolean;
  hubError?: string;
  error?: string;
}

export async function triggerSync(opts?: { force?: boolean; refreshPricing?: boolean }): Promise<SyncApiResponse> {
  const qs = new URLSearchParams();
  if (opts?.force) qs.set('force', '1');
  if (opts?.refreshPricing) qs.set('refreshPricing', '1');
  const res = await fetch(`/api/sync?${qs}`, { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchConfig(): Promise<AppConfigResponse> {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function saveConfigApi(partial: Record<string, unknown>): Promise<{ ok: boolean; config: AppConfigResponse }> {
  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(partial),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function joinHubInviteApi(payload: {
  inviteString: string;
  deviceName?: string;
  shareTitles?: boolean;
}): Promise<{ ok: boolean; config: AppConfigResponse; hubName?: string; hubId?: string; error?: string }> {
  const res = await fetch('/api/cluster/join-invite', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function disconnectHubApi(opts: {
  purgeHubData: boolean;
  purgeLocalRemoteData: boolean;
  forceLocalOnly?: boolean;
}): Promise<{
  ok: boolean;
  hubOffline?: boolean;
  error?: string;
  leaveRes?: { ok: boolean; offline?: boolean; alreadyRevoked?: boolean; purgedCalls?: number; error?: string };
  config: AppConfigResponse;
  purgedLocalCalls: number;
}> {
  const res = await fetch('/api/cluster/disconnect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(opts),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function testHubApi(): Promise<HubTestResponse> {
  const res = await fetch('/api/cluster/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  return res.json();
}

export async function refreshQuotaApi(): Promise<QuotaSnapshot> {
  const res = await fetch('/api/quota?refresh=1');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
