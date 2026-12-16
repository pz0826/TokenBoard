import { getDataRev, getMeta, localDateStr, setMeta } from './db.mjs';
import { displayModelName } from './pricing.mjs';
import { getCachedQuotaSnapshot } from './quota.mjs';

function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return localDateStr(dt.getTime());
}

export function toolDisplayName(id) {
  if (id === 'antigravity') return 'Antigravity';
  if (id === 'codex') return 'Codex';
  if (id === 'dsh') return 'DeepSeek Harness';
  return id;
}

function queryPeriodTotals(db, start, end) {
  const row = db
    .prepare(`
      SELECT
        COUNT(*) as calls,
        COUNT(DISTINCT session_id) as sessions,
        COUNT(DISTINCT date_local) as active_days,
        COALESCE(SUM(input_uncached), 0) as input_uncached,
        COALESCE(SUM(cache_read), 0) as cache_read,
        COALESCE(SUM(cache_write), 0) as cache_write,
        COALESCE(SUM(output_visible), 0) as output_visible,
        COALESCE(SUM(reasoning), 0) as reasoning,
        COALESCE(SUM(cost_usd), 0) as cost_usd,
        COALESCE(SUM(cache_saved_usd), 0) as cache_saved_usd
      FROM calls
      WHERE date_local >= ? AND date_local <= ?
    `)
    .get(start, end);

  const totalInput = row.input_uncached + row.cache_read + row.cache_write;
  const totalOutput = row.output_visible + row.reasoning;
  const totalTokens = totalInput + totalOutput;
  const cacheHitPct = totalInput > 0 ? (row.cache_read / totalInput) * 100 : 0;
  return {
    calls: row.calls,
    sessions: row.sessions,
    activeDays: row.active_days,
    totalInput,
    cacheRead: row.cache_read,
    totalOutput,
    totalTokens,
    cacheHitPct,
    costUsd: row.cost_usd,
    cacheSavedUsd: row.cache_saved_usd,
  };
}

function summarizePeriod(db, start, end) {
  const k = queryPeriodTotals(db, start, end);

  const tools = db
    .prepare(`
      SELECT tool, COUNT(*) as calls,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls WHERE date_local >= ? AND date_local <= ?
      GROUP BY tool ORDER BY tokens DESC
    `)
    .all(start, end)
    .map((t) => ({
      id: t.tool,
      label: toolDisplayName(t.tool),
      calls: t.calls,
      tokens: t.tokens,
      costUsd: t.cost_usd,
      shareTokensPct: k.totalTokens > 0 ? (t.tokens / k.totalTokens) * 100 : 0,
      shareCostPct: k.costUsd > 0 ? (t.cost_usd / k.costUsd) * 100 : 0,
    }));

  const devices = db
    .prepare(`
      SELECT device, COUNT(*) as calls,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls WHERE date_local >= ? AND date_local <= ?
      GROUP BY device ORDER BY tokens DESC
    `)
    .all(start, end)
    .map((d) => ({
      device: d.device,
      calls: d.calls,
      tokens: d.tokens,
      costUsd: d.cost_usd,
      shareTokensPct: k.totalTokens > 0 ? (d.tokens / k.totalTokens) * 100 : 0,
      shareCostPct: k.costUsd > 0 ? (d.cost_usd / k.costUsd) * 100 : 0,
    }));

  // Fetch all models in period (usually <= 15) and take union of top-6 by tokens and top-6 by cost
  // so BOTH Tokens mode and Cost mode ALWAYS have accurate top rankings and share bars!
  const allModelRows = db
    .prepare(`
      SELECT model, COUNT(*) as calls,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls WHERE date_local >= ? AND date_local <= ?
      GROUP BY model
    `)
    .all(start, end);

  const byTokensTop = [...allModelRows].sort((a, b) => b.tokens - a.tokens).slice(0, 6);
  const byCostTop = [...allModelRows].sort((a, b) => b.cost_usd - a.cost_usd).slice(0, 6);
  const modelMap = new Map();
  for (const m of [...byTokensTop, ...byCostTop]) {
    if (!modelMap.has(m.model)) {
      modelMap.set(m.model, {
        model: displayModelName(m.model),
        calls: m.calls,
        tokens: m.tokens,
        costUsd: m.cost_usd,
        shareTokensPct: k.totalTokens > 0 ? (m.tokens / k.totalTokens) * 100 : 0,
        shareCostPct: k.costUsd > 0 ? (m.cost_usd / k.costUsd) * 100 : 0,
      });
    }
  }
  const models = [...modelMap.values()].sort((a, b) => b.tokens - a.tokens);

  const mapSession = (s) => ({
    sessionId: s.session_id,
    title: s.title || s.session_id,
    device: s.device,
    tool: s.tool,
    toolLabel: toolDisplayName(s.tool),
    project: s.project || '',
    calls: s.calls,
    tokens: s.tokens,
    costUsd: s.cost_usd,
    shareTokensPct: k.totalTokens > 0 ? (s.tokens / k.totalTokens) * 100 : 0,
    shareCostPct: k.costUsd > 0 ? (s.cost_usd / k.costUsd) * 100 : 0,
  });

  const sessionQuerySql = (orderCol) => `
    SELECT session_id,
           MAX(session_title) as title,
           MAX(device) as device,
           MAX(tool) as tool,
           MAX(project) as project,
           COUNT(*) as calls,
           COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
           COALESCE(SUM(cost_usd), 0) as cost_usd
    FROM calls
    WHERE date_local >= ? AND date_local <= ?
    GROUP BY session_id
    ORDER BY ${orderCol} DESC
    LIMIT 5
  `;

  const sessionsByTokens = db.prepare(sessionQuerySql('tokens')).all(start, end).map(mapSession);
  const sessionsByCost = db.prepare(sessionQuerySql('cost_usd')).all(start, end).map(mapSession);

  return {
    start,
    end,
    tokens: k.totalTokens,
    inputTokens: k.totalInput,
    cacheRead: k.cacheRead,
    outputTokens: k.totalOutput,
    costUsd: k.costUsd,
    cacheHitPct: k.cacheHitPct,
    cacheSavedUsd: k.cacheSavedUsd,
    calls: k.calls,
    sessions: k.sessions,
    activeDays: k.activeDays,
    tools,
    devices,
    models,
    sessionsByTokens,
    sessionsByCost,
  };
}

export function buildMenubarCore(db, nowMs = Date.now()) {
  const today = localDateStr(nowMs);
  const start7d = addDays(today, -6);
  const start30d = addDays(today, -29);
  const curHour = new Date(nowMs).getHours();

  // Hourly breakdown for Today (00..23)
  const hourRows = db
    .prepare(`
      SELECT hour_local as h,
             COUNT(*) as calls,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE date_local = ?
      GROUP BY hour_local
    `)
    .all(today);
  const byHour = new Map();
  for (const r of hourRows) {
    const m = String(r.h || '').match(/\s(\d{2}):00$/);
    if (m) byHour.set(Number(m[1]), r);
  }
  const hourlyToday = [];
  for (let h = 0; h < 24; h++) {
    const hh = String(h).padStart(2, '0');
    const row = byHour.get(h);
    hourlyToday.push({
      hour: h,
      label: hh,
      shortLabel: `${hh}:00`,
      tokens: row?.tokens || 0,
      costUsd: row?.cost_usd || 0,
      calls: row?.calls || 0,
      isCurrent: h === curHour,
    });
  }

  // Single 30-day daily query powers BOTH daily7 and daily30!
  const dayRows = db
    .prepare(`
      SELECT date_local as date,
             COUNT(*) as calls,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE date_local >= ? AND date_local <= ?
      GROUP BY date_local
    `)
    .all(start30d, today);
  const byDay = new Map(dayRows.map((r) => [r.date, r]));
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const daily30 = [];
  for (let i = 0; i < 30; i++) {
    const d = addDays(start30d, i);
    const dt = new Date(d + 'T12:00:00');
    const row = byDay.get(d);
    daily30.push({
      date: d,
      label: weekdays[dt.getDay()],
      shortDate: d.slice(5),
      tokens: row?.tokens || 0,
      costUsd: row?.cost_usd || 0,
      calls: row?.calls || 0,
    });
  }
  const daily7 = daily30.slice(-7);

  return {
    todayDate: today,
    today: summarizePeriod(db, today, today),
    week: summarizePeriod(db, start7d, today),
    month: summarizePeriod(db, start30d, today),
    hourlyToday,
    daily7,
    daily30,
  };
}

function attachSyncMeta(db, core) {
  const sync = getMeta(db, 'last_sync', null);
  const devicesStatus = Object.entries(sync?.devices || {}).map(([name, info]) => ({
    name,
    ok: Boolean(info?.ok),
    scannedFiles: info?.scannedFiles || 0,
  }));
  const quotaSnap = getCachedQuotaSnapshot(db);
  return {
    ...core,
    devicesStatus,
    hubOk: sync?.hub ? Boolean(sync.hub.ok) : null,
    quotas: quotaSnap?.providers || [],
    lastSyncAt: sync?.finishedAt || null,
  };
}

let cachedKey = null;
let cachedCore = null;

export function getCachedMenubarPayload(db, nowMs = Date.now()) {
  const today = localDateStr(nowMs);
  const curHour = new Date(nowMs).getHours();
  const rev = getDataRev(db);
  const key = `${today}:${curHour}:${rev}`;
  if (cachedKey !== key || !cachedCore) {
    cachedCore = buildMenubarCore(db, nowMs);
    cachedKey = key;
  }
  return attachSyncMeta(db, cachedCore);
}

export function invalidateMenubarCache() {
  cachedKey = null;
  cachedCore = null;
}

export function materializeMenubarSnapshot(db, nowMs = Date.now()) {
  const core = buildMenubarCore(db, nowMs);
  const payload = attachSyncMeta(db, core);
  const rev = getDataRev(db);
  cachedKey = `${core.todayDate}:${new Date(nowMs).getHours()}:${rev}`;
  cachedCore = core;
  setMeta(db, 'menubar_snapshot', {
    generatedDate: core.todayDate,
    dataRev: rev,
    generatedAt: nowMs,
    payload,
  });
  return payload;
}
