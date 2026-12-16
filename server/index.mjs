import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getDb,
  getMeta,
  closeDb,
  localDateStr,
  purgeRemoteDevicesData,
  renameDeviceById,
  setMeta,
} from './db.mjs';
import { getPublicConfig, loadConfig, saveConfig } from './config.mjs';
import {
  joinHubWithInvite,
  leaveHub,
  notifyHubPrivacyChange,
  notifyHubRenameDevice,
  queuePendingHubRename,
  testHubConnection,
} from './hub-client.mjs';
import { getCachedQuotaSnapshot, refreshQuotaSnapshot } from './quota.mjs';
import {
  ensurePricingLoaded,
  getActivePricingMeta,
  displayModelName,
  listPricingForModels,
  decomposeModelCost,
} from './pricing.mjs';
import { runSync, getLastSyncStatus } from './sync.mjs';
import { getCachedMenubarPayload, invalidateMenubarCache, materializeMenubarSnapshot } from './menubar.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = process.env.TOKEN_BOARD_WEB_DIR
  ? path.resolve(process.env.TOKEN_BOARD_WEB_DIR)
  : path.resolve(__dirname, '..', 'dist-web');
const PORT = Number(process.env.PORT || 4848);
const HOST = process.env.HOST || '127.0.0.1';
const NO_BG_SYNC = process.argv.includes('--no-bg-sync') || process.env.TOKEN_BOARD_NO_BG_SYNC === '1';

export function weekStartDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow; // Monday-aligned week
  dt.setDate(dt.getDate() + offset);
  return localDateStr(dt.getTime());
}

export function compareCallIdNumeric(aId, bId) {
  const aParts = String(aId).split(':');
  const bParts = String(bId).split(':');
  const aTail = aParts[aParts.length - 1] || '';
  const bTail = bParts[bParts.length - 1] || '';
  const aNums = aTail.match(/^(\d+)(?:_(\d+))?$/);
  const bNums = bTail.match(/^(\d+)(?:_(\d+))?$/);
  if (aNums && bNums) {
    const diff1 = Number(aNums[1]) - Number(bNums[1]);
    if (diff1 !== 0) return diff1;
    const diff2 = Number(aNums[2] || 0) - Number(bNums[2] || 0);
    if (diff2 !== 0) return diff2;
  }
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return localDateStr(dt.getTime());
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(s) {
  if (typeof s !== 'string' || !ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function resolveDateRange(period, fromParam, toParam, db) {
  const today = localDateStr(Date.now());
  if (period === 'custom' && isValidIsoDate(fromParam) && isValidIsoDate(toParam)) {
    const [start, end] = fromParam <= toParam ? [fromParam, toParam] : [toParam, fromParam];
    const rawDays = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
    const days = Math.max(1, Math.min(3660, Number.isFinite(rawDays) ? rawDays : 1));
    const boundedStart = rawDays > 3660 ? addDays(end, -(days - 1)) : start;
    return {
      start: boundedStart,
      end,
      prevStart: addDays(boundedStart, -days),
      prevEnd: addDays(boundedStart, -1),
      granularity: days <= 3 ? 'hour' : 'day',
    };
  }
  if (period === 'today') {
    return { start: today, end: today, prevStart: addDays(today, -1), prevEnd: addDays(today, -1), granularity: 'hour' };
  }
  if (period === '7d') {
    const start = addDays(today, -6);
    return { start, end: today, prevStart: addDays(start, -7), prevEnd: addDays(start, -1), granularity: 'day' };
  }
  if (period === '30d') {
    const start = addDays(today, -29);
    return { start, end: today, prevStart: addDays(start, -30), prevEnd: addDays(start, -1), granularity: 'day' };
  }
  if (period === '90d') {
    const start = addDays(today, -89);
    return { start, end: today, prevStart: addDays(start, -90), prevEnd: addDays(start, -1), granularity: 'day' };
  }
  // 'all'
  const minRow = db.prepare('SELECT MIN(date_local) as min_d FROM calls').get();
  const start = minRow?.min_d || addDays(today, -29);
  return { start, end: today, prevStart: null, prevEnd: null, granularity: 'day' };
}

function buildWhere({ start, end, device, tool }) {
  const conds = ['date_local >= ?', 'date_local <= ?'];
  const params = [start, end];
  if (device && device !== 'all') {
    conds.push('device = ?');
    params.push(device);
  }
  if (tool && tool !== 'all') {
    conds.push('tool = ?');
    params.push(tool);
  }
  return { sql: conds.join(' AND '), params };
}

function queryTotals(db, where) {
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
        COALESCE(SUM(cache_saved_usd), 0) as cache_saved_usd,
        COALESCE(SUM(unpriced), 0) as unpriced_calls
      FROM calls
      WHERE ${where.sql}
    `)
    .get(...where.params);

  const totalInput = row.input_uncached + row.cache_read + row.cache_write;
  const totalOutput = row.output_visible + row.reasoning;
  const totalTokens = totalInput + totalOutput;
  const cacheHitPct = totalInput > 0 ? (row.cache_read / totalInput) * 100 : 0;
  return {
    calls: row.calls,
    sessions: row.sessions,
    activeDays: row.active_days,
    inputUncached: row.input_uncached,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    totalInput,
    outputVisible: row.output_visible,
    reasoning: row.reasoning,
    totalOutput,
    totalTokens,
    cacheHitPct,
    costUsd: row.cost_usd,
    cacheSavedUsd: row.cache_saved_usd,
    unpricedCalls: row.unpriced_calls,
  };
}

function pctDelta(cur, prev) {
  if (prev === null || prev === undefined || prev <= 0) return null;
  return ((cur - prev) / prev) * 100;
}

export function handleDashboard(url, dbOverride = null) {
  const db = dbOverride || getDb();
  const period = url.searchParams.get('period') || '30d';
  const fromParam = url.searchParams.get('from') || '';
  const toParam = url.searchParams.get('to') || '';
  const device = url.searchParams.get('device') || 'all';
  const tool = url.searchParams.get('tool') || 'all';
  const groupBy = url.searchParams.get('groupBy') || 'model'; // model | tool | device | project
  const metric = url.searchParams.get('metric') || 'cost'; // cost | tokens

  const range = resolveDateRange(period, fromParam, toParam, db);
  const where = buildWhere({ start: range.start, end: range.end, device, tool });
  const kpi = queryTotals(db, where);

  let prevKpi = null;
  const prevModelMap = new Map();
  if (range.prevStart && range.prevEnd) {
    const prevWhere = buildWhere({ start: range.prevStart, end: range.prevEnd, device, tool });
    prevKpi = queryTotals(db, prevWhere);
    const prevModels = db
      .prepare(`
        SELECT model,
               COALESCE(SUM(cost_usd), 0) as cost_usd,
               COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens
        FROM calls WHERE ${prevWhere.sql} GROUP BY model
      `)
      .all(...prevWhere.params);
    for (const pm of prevModels) prevModelMap.set(pm.model, pm);
  }

  // Time buckets & stacked series
  const timeCol = range.granularity === 'hour' ? 'hour_local' : 'date_local';
  const groupCol =
    groupBy === 'tool' ? 'tool' : groupBy === 'device' ? 'device' : groupBy === 'project' ? 'project' : 'model';

  const rawSeries = db
    .prepare(`
      SELECT ${timeCol} as bucket, ${groupCol} as grp, MAX(vendor) as vendor,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens,
             COALESCE(SUM(input_uncached), 0) as input_uncached,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(output_visible + reasoning), 0) as total_output,
             COUNT(*) as calls
      FROM calls
      WHERE ${where.sql}
      GROUP BY bucket, grp
      ORDER BY bucket ASC
    `)
    .all(...where.params);

  // Rank groups by selected metric, keep top 7 + "Other"
  const grpTotals = new Map();
  const grpMeta = new Map();
  for (const r of rawSeries) {
    const v = metric === 'tokens' ? r.total_tokens : r.cost_usd;
    grpTotals.set(r.grp, (grpTotals.get(r.grp) || 0) + v);
    if (!grpMeta.has(r.grp)) grpMeta.set(r.grp, { vendor: r.vendor });
  }
  const rankedGrps = [...grpTotals.entries()].sort((a, b) => b[1] - a[1]);
  const topKeys = rankedGrps.slice(0, 7).map(([k]) => k);
  const topSet = new Set(topKeys);
  const hasOther = rankedGrps.length > 7;

  // Build continuous bucket axis (auto-aggregates weekly if daily span > 400 days so recent usage is never clipped!)
  let buckets = [];
  let effectiveGranularity = range.granularity;
  if (range.granularity === 'hour') {
    const daysSpan = Math.min(3, Math.max(1, Math.round((Date.parse(range.end) - Date.parse(range.start)) / 86400000) + 1));
    for (let i = 0; i < daysSpan; i++) {
      const ds = addDays(range.start, i);
      for (let h = 0; h < 24; h++) buckets.push(`${ds} ${String(h).padStart(2, '0')}:00`);
    }
    // Trim leading/trailing empty hours on 'today' to current hour
    const nowHour = `${localDateStr(Date.now())} ${String(new Date().getHours()).padStart(2, '0')}:00`;
    buckets = buckets.filter((b) => b <= nowHour);
  } else {
    const firstActive = rawSeries.length > 0 ? rawSeries[0].bucket : range.start;
    const axisStart = period === 'all' ? firstActive : range.start;
    const axisDays = Math.max(1, Math.round((Date.parse(range.end) - Date.parse(axisStart)) / 86400000) + 1);
    if (axisDays > 400) {
      effectiveGranularity = 'week';
      let cur = weekStartDate(axisStart);
      const endWeek = weekStartDate(range.end);
      while (cur <= endWeek && buckets.length < 600) {
        buckets.push(cur);
        cur = addDays(cur, 7);
      }
    } else {
      let cur = axisStart;
      while (cur <= range.end && buckets.length < 4000) {
        buckets.push(cur);
        cur = addDays(cur, 1);
      }
    }
  }

  const bucketMap = new Map(buckets.map((b) => [b, {}]));
  for (const r of rawSeries) {
    const targetBucket = effectiveGranularity === 'week' ? weekStartDate(r.bucket) : r.bucket;
    if (!bucketMap.has(targetBucket)) continue;
    const targetKey = topSet.has(r.grp) ? r.grp : 'Other';
    const cell = bucketMap.get(targetBucket);
    if (!cell[targetKey]) cell[targetKey] = { cost: 0, tokens: 0, calls: 0 };
    cell[targetKey].cost += r.cost_usd;
    cell[targetKey].tokens += r.total_tokens;
    cell[targetKey].calls += r.calls;
  }

  const groups = topKeys.map((k) => ({
    key: k,
    label: groupBy === 'model' ? displayModelName(k) : groupBy === 'tool' ? toolDisplayName(k) : k,
    vendor: groupBy === 'model' ? (grpMeta.get(k)?.vendor || 'Other') : groupBy === 'tool' ? toolVendor(k) : 'Other',
  }));
  if (hasOther) groups.push({ key: 'Other', label: 'Other', vendor: 'Other' });

  const seriesPoints = buckets.map((b) => ({
    bucket: b,
    values: bucketMap.get(b) || {},
  }));

  // Compute per-tier breakdown for every model (Fast 2x vs Standard vs >272k long context),
  // ranked by active metric (Cost mode = highest-spend tier first; Tokens mode = highest-token tier first).
  const rateTierRows = db
    .prepare(`
      SELECT model, rate_summary,
             COUNT(*) as calls,
             COUNT(DISTINCT session_id) as sessions,
             COALESCE(SUM(input_uncached), 0) as input_uncached,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(cache_write), 0) as cache_write,
             COALESCE(SUM(output_visible), 0) as output_visible,
             COALESCE(SUM(reasoning), 0) as reasoning,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE ${where.sql}
      GROUP BY model, rate_summary
      ORDER BY ${metric === 'tokens' ? 'SUM(input_uncached + cache_read + cache_write + output_visible + reasoning)' : 'SUM(cost_usd)'} DESC, COUNT(*) DESC
    `)
    .all(...where.params);

  const tiersByModel = new Map();
  for (const r of rateTierRows) {
    const totalInput = r.input_uncached + r.cache_read + r.cache_write;
    const totalOutput = r.output_visible + r.reasoning;
    const totalTokens = totalInput + totalOutput;
    const tierObj = {
      rateSummary: r.rate_summary || 'unpriced',
      calls: r.calls,
      sessions: r.sessions,
      inputUncached: r.input_uncached,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      totalInput,
      outputVisible: r.output_visible,
      reasoning: r.reasoning,
      totalOutput,
      totalTokens,
      cacheHitPct: totalInput > 0 ? (r.cache_read / totalInput) * 100 : 0,
      costUsd: r.cost_usd,
      shareCostPct: kpi.costUsd > 0 ? (r.cost_usd / kpi.costUsd) * 100 : 0,
      shareTokensPct: kpi.totalTokens > 0 ? (totalTokens / kpi.totalTokens) * 100 : 0,
    };
    if (!tiersByModel.has(r.model)) tiersByModel.set(r.model, []);
    tiersByModel.get(r.model).push(tierObj);
  }

  // Models leaderboard
  const modelRows = db
    .prepare(`
      SELECT model, MAX(vendor) as vendor,
             COUNT(*) as calls,
             COUNT(DISTINCT session_id) as sessions,
             COALESCE(SUM(input_uncached), 0) as input_uncached,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(cache_write), 0) as cache_write,
             COALESCE(SUM(output_visible), 0) as output_visible,
             COALESCE(SUM(reasoning), 0) as reasoning,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(cache_saved_usd), 0) as cache_saved_usd,
             SUM(unpriced) as unpriced_calls
      FROM calls
      WHERE ${where.sql}
      GROUP BY model
      ORDER BY ${metric === 'tokens' ? 'SUM(input_uncached + cache_read + cache_write + output_visible + reasoning)' : 'SUM(cost_usd)'} DESC
    `)
    .all(...where.params);

  const models = modelRows.map((m) => {
    const totalInput = m.input_uncached + m.cache_read + m.cache_write;
    const totalOutput = m.output_visible + m.reasoning;
    const totalTokens = totalInput + totalOutput;
    const prev = prevModelMap.get(m.model);
    const rateTiers = tiersByModel.get(m.model) || [];
    return {
      model: m.model,
      displayName: displayModelName(m.model),
      vendor: m.vendor,
      rateSummary: rateTiers[0]?.rateSummary || 'unpriced',
      rateVariants: rateTiers.length || 1,
      rateTiers,
      calls: m.calls,
      sessions: m.sessions,
      inputUncached: m.input_uncached,
      cacheRead: m.cache_read,
      cacheWrite: m.cache_write,
      totalInput,
      outputVisible: m.output_visible,
      reasoning: m.reasoning,
      totalOutput,
      totalTokens,
      cacheHitPct: totalInput > 0 ? (m.cache_read / totalInput) * 100 : 0,
      costUsd: m.cost_usd,
      cacheSavedUsd: m.cache_saved_usd,
      shareCostPct: kpi.costUsd > 0 ? (m.cost_usd / kpi.costUsd) * 100 : 0,
      shareTokensPct: kpi.totalTokens > 0 ? (totalTokens / kpi.totalTokens) * 100 : 0,
      deltaCostPct: pctDelta(m.cost_usd, prev?.cost_usd),
      deltaTokensPct: pctDelta(totalTokens, prev?.total_tokens),
      unpricedCalls: m.unpriced_calls,
    };
  });

  // Projects leaderboard (unified across all devices)
  const projectRows = db
    .prepare(`
      SELECT project,
             GROUP_CONCAT(DISTINCT device) as devices,
             GROUP_CONCAT(DISTINCT tool) as tools,
             COUNT(*) as calls,
             COUNT(DISTINCT session_id) as sessions,
             COALESCE(SUM(input_uncached + cache_read + cache_write), 0) as total_input,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(output_visible + reasoning), 0) as total_output,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE ${where.sql}
      GROUP BY project
      ORDER BY ${metric === 'tokens' ? 'total_tokens' : 'cost_usd'} DESC
      LIMIT 25
    `)
    .all(...where.params)
    .map((p) => ({
      project: p.project,
      devices: (p.devices || '').split(',').filter(Boolean),
      tools: (p.tools || '').split(',').filter(Boolean),
      calls: p.calls,
      sessions: p.sessions,
      totalTokens: p.total_tokens,
      cacheRead: p.cache_read,
      cacheHitPct: p.total_input > 0 ? (p.cache_read / p.total_input) * 100 : 0,
      costUsd: p.cost_usd,
      shareCostPct: kpi.costUsd > 0 ? (p.cost_usd / kpi.costUsd) * 100 : 0,
      shareTokensPct: kpi.totalTokens > 0 ? (p.total_tokens / kpi.totalTokens) * 100 : 0,
    }));

  // Top sessions leaderboard
  const sessionRows = db
    .prepare(`
      SELECT session_id, MAX(session_title) as title, MAX(device) as device, MAX(tool) as tool,
             MAX(project) as project, MAX(model) as primary_model,
             COUNT(*) as calls,
             MIN(ts_ms) as first_ts, MAX(ts_ms) as last_ts,
             COALESCE(SUM(input_uncached + cache_read + cache_write), 0) as total_input,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE ${where.sql}
      GROUP BY session_id
      ORDER BY ${metric === 'tokens' ? 'total_tokens' : 'cost_usd'} DESC
      LIMIT 30
    `)
    .all(...where.params)
    .map((s) => ({
      sessionId: s.session_id,
      title: s.title,
      device: s.device,
      tool: s.tool,
      toolLabel: toolDisplayName(s.tool),
      project: s.project,
      model: displayModelName(s.primary_model),
      calls: s.calls,
      firstTs: s.first_ts,
      lastTs: s.last_ts,
      totalTokens: s.total_tokens,
      cacheHitPct: s.total_input > 0 ? (s.cache_read / s.total_input) * 100 : 0,
      costUsd: s.cost_usd,
    }));

  // Device & Tool breakdowns (for quick overview pills/bars)
  const devices = db
    .prepare(`
      SELECT device, COUNT(*) as calls, COUNT(DISTINCT session_id) as sessions,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(input_uncached + cache_read + cache_write), 0) as total_input,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE ${where.sql}
      GROUP BY device
      ORDER BY ${metric === 'tokens' ? 'total_tokens' : 'cost_usd'} DESC
    `)
    .all(...where.params)
    .map((d) => ({
      device: d.device,
      calls: d.calls,
      sessions: d.sessions,
      totalTokens: d.total_tokens,
      cacheHitPct: d.total_input > 0 ? (d.cache_read / d.total_input) * 100 : 0,
      costUsd: d.cost_usd,
      shareCostPct: kpi.costUsd > 0 ? (d.cost_usd / kpi.costUsd) * 100 : 0,
      shareTokensPct: kpi.totalTokens > 0 ? (d.total_tokens / kpi.totalTokens) * 100 : 0,
    }));

  const tools = db
    .prepare(`
      SELECT tool, COUNT(*) as calls, COUNT(DISTINCT session_id) as sessions,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(input_uncached + cache_read + cache_write), 0) as total_input,
             COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM calls
      WHERE ${where.sql}
      GROUP BY tool
      ORDER BY ${metric === 'tokens' ? 'total_tokens' : 'cost_usd'} DESC
    `)
    .all(...where.params)
    .map((t) => ({
      tool: t.tool,
      label: toolDisplayName(t.tool),
      vendor: toolVendor(t.tool),
      calls: t.calls,
      sessions: t.sessions,
      totalTokens: t.total_tokens,
      cacheHitPct: t.total_input > 0 ? (t.cache_read / t.total_input) * 100 : 0,
      costUsd: t.cost_usd,
      shareCostPct: kpi.costUsd > 0 ? (t.cost_usd / kpi.costUsd) * 100 : 0,
      shareTokensPct: kpi.totalTokens > 0 ? (t.total_tokens / kpi.totalTokens) * 100 : 0,
    }));

  const spanDays = Math.max(1, Math.round((Date.parse(range.end) - Date.parse(range.start)) / 86400000) + 1);

  return {
    range: { ...range, granularity: effectiveGranularity, spanDays },
    kpi: {
      ...kpi,
      deltaCostPct: prevKpi ? pctDelta(kpi.costUsd, prevKpi.costUsd) : null,
      deltaTokensPct: prevKpi ? pctDelta(kpi.totalTokens, prevKpi.totalTokens) : null,
      dailyAvgCost: kpi.costUsd / Math.max(1, kpi.activeDays || 1),
      dailyAvgTokens: kpi.totalTokens / Math.max(1, kpi.activeDays || 1),
    },
    series: { granularity: effectiveGranularity, groupBy, groups, points: seriesPoints },
    models,
    projects: projectRows,
    sessions: sessionRows,
    devices,
    tools,
  };
}

function handleHeatmap(url) {
  const db = getDb();
  const device = url.searchParams.get('device') || 'all';
  const tool = url.searchParams.get('tool') || 'all';
  const today = localDateStr(Date.now());
  const start = addDays(today, -364);
  const where = buildWhere({ start, end: today, device, tool });

  const rows = db
    .prepare(`
      SELECT date_local as date,
             COUNT(*) as calls,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as tokens,
             COALESCE(SUM(cost_usd), 0) as cost
      FROM calls
      WHERE ${where.sql}
      GROUP BY date_local
      ORDER BY date_local ASC
    `)
    .all(...where.params);

  return { start, end: today, days: rows };
}

function handleFlow(url) {
  const db = getDb();
  const period = url.searchParams.get('period') || '30d';
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const device = url.searchParams.get('device') || 'all';
  const tool = url.searchParams.get('tool') || 'all';
  const metric = url.searchParams.get('metric') === 'tokens' ? 'tokens' : 'cost';
  const mode = url.searchParams.get('mode') === 'project' ? 'project' : 'breakdown';

  const range = resolveDateRange(period, from, to, db);
  const where = buildWhere({ start: range.start, end: range.end, device, tool });

  const nodesMap = new Map();
  const linksMap = new Map();

  const addNode = (id, label, column, meta = {}) => {
    if (!nodesMap.has(id)) nodesMap.set(id, { id, label, column, ...meta });
  };
  const addLink = (source, target, value) => {
    if (!(value > 0)) return;
    const key = `${source}|||${target}`;
    linksMap.set(key, (linksMap.get(key) || 0) + value);
  };

  // Top 8 models overall for clean Sankey readability
  const topModels = db
    .prepare(`
      SELECT model,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens
      FROM calls WHERE ${where.sql}
      GROUP BY model
      ORDER BY ${metric === 'tokens' ? 'total_tokens' : 'cost_usd'} DESC
      LIMIT 8
    `)
    .all(...where.params)
    .map((r) => r.model);
  const topModelSet = new Set(topModels);

  if (mode === 'project') {
    const totRow = db
      .prepare(`
        SELECT COALESCE(SUM(cost_usd), 0) as cost_usd,
               COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens
        FROM calls WHERE ${where.sql}
      `)
      .get(...where.params);
    const totalMetric = metric === 'tokens' ? (totRow?.total_tokens || 0) : (totRow?.cost_usd || 0);
    const minShare = totalMetric * 0.005; // Fold tiny <0.5% long-tail projects into Other Projects for crisp Sankey

    const topProjects = db
      .prepare(`
        SELECT project,
               COALESCE(SUM(cost_usd), 0) as cost_usd,
               COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens
        FROM calls WHERE ${where.sql}
        GROUP BY project
        ORDER BY ${metric === 'tokens' ? 'total_tokens' : 'cost_usd'} DESC
        LIMIT 8
      `)
      .all(...where.params)
      .filter((r) => (metric === 'tokens' ? r.total_tokens : r.cost_usd) >= minShare)
      .map((r) => r.project);
    const topProjSet = new Set(topProjects);

    const rows = db
      .prepare(`
        SELECT device, tool, model, project,
               COALESCE(SUM(cost_usd), 0) as cost_usd,
               COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens
        FROM calls WHERE ${where.sql}
        GROUP BY device, tool, model, project
      `)
      .all(...where.params);

    for (const r of rows) {
      const val = metric === 'tokens' ? r.total_tokens : r.cost_usd;
      if (!(val > 0)) continue;
      const devId = `dev:${r.device}`;
      const toolLabel = toolDisplayName(r.tool);
      const toolId = `tool:${toolLabel}`;
      const mLabel = topModelSet.has(r.model) ? displayModelName(r.model) : 'Other Models';
      const mId = `model:${mLabel}`;
      const pLabel = topProjSet.has(r.project) ? (r.project || 'unknown') : 'Other Projects';
      const pId = `proj:${pLabel}`;

      addNode(devId, r.device, 0, { kind: 'device' });
      addNode(toolId, toolLabel, 1, { kind: 'tool' });
      addNode(mId, mLabel, 2, { kind: 'model' });
      addNode(pId, pLabel, 3, { kind: 'project' });

      addLink(devId, toolId, val);
      addLink(toolId, mId, val);
      addLink(mId, pId, val);
    }
  } else {
    // Breakdown mode: Device -> Tool -> Model -> Token/Cost Component
    const rows = db
      .prepare(`
        SELECT device, tool, model,
               COALESCE(SUM(input_uncached), 0) as input_uncached,
               COALESCE(SUM(cache_read), 0) as cache_read,
               COALESCE(SUM(cache_write), 0) as cache_write,
               COALESCE(SUM(output_visible), 0) as output_visible,
               COALESCE(SUM(reasoning), 0) as reasoning,
               COALESCE(SUM(cost_usd), 0) as cost_usd
        FROM calls WHERE ${where.sql}
        GROUP BY device, tool, model
      `)
      .all(...where.params);

    for (const r of rows) {
      const totalTokens = r.input_uncached + r.cache_read + r.cache_write + r.output_visible + r.reasoning;
      const val = metric === 'tokens' ? totalTokens : r.cost_usd;
      if (!(val > 0)) continue;

      const devId = `dev:${r.device}`;
      const toolLabel = toolDisplayName(r.tool);
      const toolId = `tool:${toolLabel}`;
      const mLabel = topModelSet.has(r.model) ? displayModelName(r.model) : 'Other Models';
      const mId = `model:${mLabel}`;

      addNode(devId, r.device, 0, { kind: 'device' });
      addNode(toolId, toolLabel, 1, { kind: 'tool' });
      addNode(mId, mLabel, 2, { kind: 'model' });

      addLink(devId, toolId, val);
      addLink(toolId, mId, val);

      if (metric === 'tokens') {
        const comps = [
          ['cat:Cache Read', 'Cache Read', r.cache_read],
          ['cat:Uncached Input', 'Uncached Input', r.input_uncached],
          ['cat:Output & Thinking', 'Output & Thinking', r.output_visible + r.reasoning],
          ['cat:Cache Write', 'Cache Write', r.cache_write],
        ];
        for (const [cid, clabel, cval] of comps) {
          if (cval > 0) {
            addNode(cid, clabel, 3, { kind: 'category' });
            addLink(mId, cid, cval);
          }
        }
      } else {
        const dec = decomposeModelCost(r.model, {
          inputUncached: r.input_uncached,
          cacheRead: r.cache_read,
          cacheWrite: r.cache_write,
          outputVisible: r.output_visible,
          reasoning: r.reasoning,
          totalCostUsd: r.cost_usd,
        });
        const comps = [
          ['cat:Cache Read', 'Cache Read', dec.cacheReadCost],
          ['cat:Uncached Input', 'Uncached Input', dec.inputCost],
          ['cat:Output & Thinking', 'Output & Thinking', dec.outputCost],
          ['cat:Cache Write', 'Cache Write', dec.cacheWriteCost],
        ];
        for (const [cid, clabel, cval] of comps) {
          if (cval > 0.0001) {
            addNode(cid, clabel, 3, { kind: 'category' });
            addLink(mId, cid, cval);
          }
        }
      }
    }
  }

  const links = [...linksMap.entries()]
    .map(([k, value]) => {
      const [source, target] = k.split('|||');
      return { source, target, value: metric === 'cost' ? +value.toFixed(4) : Math.round(value) };
    })
    .filter((l) => l.value > 0);

  const used = new Set();
  for (const l of links) {
    used.add(l.source);
    used.add(l.target);
  }
  const nodes = [...nodesMap.values()].filter((n) => used.has(n.id));
  const total = links
    .filter((l) => l.source.startsWith('dev:'))
    .reduce((s, l) => s + l.value, 0);

  return { mode, metric, total, nodes, links };
}

function handleSessionsList(url) {
  const db = getDb();
  const period = url.searchParams.get('period') || '30d';
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const device = url.searchParams.get('device') || 'all';
  const tool = url.searchParams.get('tool') || 'all';
  const q = (url.searchParams.get('q') || '').trim();
  const sort = url.searchParams.get('sort') || 'cost';
  const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit') || 80)));
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));

  const range = resolveDateRange(period, from, to, db);
  const where = buildWhere({ start: range.start, end: range.end, device, tool });

  const clauses = [where.sql];
  const params = [...where.params];
  if (q) {
    clauses.push('(session_title LIKE ? OR project LIKE ? OR model LIKE ? OR session_id LIKE ?)');
    const pat = `%${q}%`;
    params.push(pat, pat, pat, pat);
  }
  const whereSql = clauses.join(' AND ');

  const orderMap = {
    cost: 'cost_usd DESC',
    tokens: 'total_tokens DESC',
    recent: 'last_ts DESC',
    calls: 'calls DESC',
    context: 'peak_context DESC',
  };
  const orderSql = orderMap[sort] || 'cost_usd DESC';

  const totalRow = db
    .prepare(`SELECT COUNT(DISTINCT session_id) as c FROM calls WHERE ${whereSql}`)
    .get(...params);

  const rows = db
    .prepare(`
      SELECT session_id,
             MAX(session_title) as title,
             MAX(device) as device,
             MAX(tool) as tool,
             MAX(project) as project,
             GROUP_CONCAT(DISTINCT model) as models_csv,
             COUNT(*) as calls,
             MIN(ts_ms) as first_ts,
             MAX(ts_ms) as last_ts,
             COALESCE(SUM(input_uncached), 0) as input_uncached,
             COALESCE(SUM(cache_read), 0) as cache_read,
             COALESCE(SUM(cache_write), 0) as cache_write,
             COALESCE(SUM(output_visible), 0) as output_visible,
             COALESCE(SUM(reasoning), 0) as reasoning,
             COALESCE(SUM(input_uncached + cache_read + cache_write), 0) as total_input,
             COALESCE(SUM(input_uncached + cache_read + cache_write + output_visible + reasoning), 0) as total_tokens,
             COALESCE(MAX(input_uncached + cache_read + cache_write), 0) as peak_context,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(cache_saved_usd), 0) as cache_saved_usd
      FROM calls
      WHERE ${whereSql}
      GROUP BY session_id
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset)
    .map((s) => {
      const models = (s.models_csv || '')
        .split(',')
        .filter(Boolean)
        .map((m) => displayModelName(m));
      return {
        sessionId: s.session_id,
        title: s.title,
        device: s.device,
        tool: s.tool,
        toolLabel: toolDisplayName(s.tool),
        project: s.project,
        models,
        primaryModel: models[0] || 'Unknown',
        calls: s.calls,
        firstTs: s.first_ts,
        lastTs: s.last_ts,
        durationMs: Math.max(0, s.last_ts - s.first_ts),
        inputUncached: s.input_uncached,
        cacheRead: s.cache_read,
        cacheWrite: s.cache_write,
        outputVisible: s.output_visible,
        reasoning: s.reasoning,
        totalTokens: s.total_tokens,
        peakContext: s.peak_context,
        cacheHitPct: s.total_input > 0 ? (s.cache_read / s.total_input) * 100 : 0,
        costUsd: s.cost_usd,
        cacheSavedUsd: s.cache_saved_usd,
      };
    });

  return { total: totalRow?.c || 0, limit, offset, range, sessions: rows };
}

export function handleSessionDetail(sessionId, dbOverride = null) {
  const db = dbOverride || getDb();
  const rows = db
    .prepare(`
      SELECT id, device, tool, model, raw_model, vendor, project, session_id, session_title,
             ts_ms, date_local, hour_local,
             input_uncached, cache_read, cache_write, output_visible, reasoning,
             cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary
      FROM calls
      WHERE session_id = ?
      ORDER BY ts_ms ASC, id ASC
    `)
    .all(sessionId);

  if (rows.length === 0) return null;

  // Fix tied-timestamp turn ordering: sort trailing numeric sequence/ordinal numerically (#99 before #100)
  rows.sort((a, b) => (a.ts_ms - b.ts_ms) || compareCallIdNumeric(a.id, b.id));

  let cumCost = 0;
  let cumTokens = 0;
  let totalInUncached = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalOutVisible = 0;
  let totalReasoning = 0;
  let totalCacheSaved = 0;
  let peakContext = 0;

  const modelAgg = new Map();
  const calls = rows.map((r, idx) => {
    const contextTokens = r.input_uncached + r.cache_read + r.cache_write;
    const totalTokens = contextTokens + r.output_visible + r.reasoning;
    cumCost += r.cost_usd;
    cumTokens += totalTokens;
    totalInUncached += r.input_uncached;
    totalCacheRead += r.cache_read;
    totalCacheWrite += r.cache_write;
    totalOutVisible += r.output_visible;
    totalReasoning += r.reasoning;
    totalCacheSaved += r.cache_saved_usd;
    if (contextTokens > peakContext) peakContext = contextTokens;

    const mName = displayModelName(r.model);
    if (!modelAgg.has(mName)) {
      modelAgg.set(mName, { model: mName, calls: 0, totalTokens: 0, costUsd: 0 });
    }
    const ma = modelAgg.get(mName);
    ma.calls += 1;
    ma.totalTokens += totalTokens;
    ma.costUsd += r.cost_usd;

    return {
      id: r.id,
      turn: idx + 1,
      tsMs: r.ts_ms,
      dateLocal: r.date_local,
      hourLocal: r.hour_local,
      model: mName,
      rawModel: r.raw_model,
      inputUncached: r.input_uncached,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      outputVisible: r.output_visible,
      reasoning: r.reasoning,
      contextTokens,
      totalTokens,
      cacheHitPct: contextTokens > 0 ? (r.cache_read / contextTokens) * 100 : 0,
      costUsd: r.cost_usd,
      cacheSavedUsd: r.cache_saved_usd,
      cumulativeCostUsd: cumCost,
      cumulativeTokens: cumTokens,
      rateSummary: r.rate_summary,
      unpriced: Boolean(r.unpriced),
    };
  });

  const first = rows[0];
  const last = rows[rows.length - 1];
  const totalInput = totalInUncached + totalCacheRead + totalCacheWrite;
  const modelMix = [...modelAgg.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  return {
    session: {
      sessionId,
      title: last.session_title || first.session_title,
      device: first.device,
      tool: first.tool,
      toolLabel: toolDisplayName(first.tool),
      project: last.project || first.project,
      calls: rows.length,
      firstTs: first.ts_ms,
      lastTs: last.ts_ms,
      durationMs: Math.max(0, last.ts_ms - first.ts_ms),
      inputUncached: totalInUncached,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      totalInput,
      outputVisible: totalOutVisible,
      reasoning: totalReasoning,
      totalOutput: totalOutVisible + totalReasoning,
      totalTokens: cumTokens,
      peakContext,
      cacheHitPct: totalInput > 0 ? (totalCacheRead / totalInput) * 100 : 0,
      costUsd: cumCost,
      cacheSavedUsd: totalCacheSaved,
      primaryModel: modelMix[0]?.model || displayModelName(first.model),
    },
    modelMix,
    calls,
  };
}

function handleMenubar() {
  return getCachedMenubarPayload(getDb());
}

function handleMeta() {
  const db = getDb();
  const cfg = loadConfig();
  const devices = db.prepare('SELECT DISTINCT device FROM calls ORDER BY device').all().map((r) => r.device);
  const tools = db.prepare('SELECT DISTINCT tool FROM calls ORDER BY tool').all().map((r) => ({
    id: r.tool,
    label: toolDisplayName(r.tool),
  }));
  const span = db.prepare('SELECT MIN(date_local) as minDate, MAX(date_local) as maxDate, COUNT(*) as totalCalls FROM calls').get();
  return {
    devices,
    tools,
    span,
    pricing: getActivePricingMeta(),
    lastSync: getLastSyncStatus(),
    quotas: getCachedQuotaSnapshot(db),
    config: {
      deviceId: cfg.deviceId,
      deviceName: cfg.deviceName,
      hubEnabled: cfg.hub.enabled,
      hubUrl: cfg.hub.url,
      hubName: cfg.hub.hubName,
      hubStatus: cfg.hub.status,
      revokedReason: cfg.hub.revokedReason,
      shareTitles: cfg.hub.shareTitles,
    },
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 1024 * 1024) {
        req.destroy(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error(`Invalid JSON body: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

function handlePricing() {
  const db = getDb();
  const observedModels = db.prepare('SELECT DISTINCT model FROM calls ORDER BY model').all().map((r) => r.model);
  return {
    meta: getActivePricingMeta(),
    models: listPricingForModels(observedModels),
  };
}

function toolDisplayName(id) {
  if (id === 'antigravity') return 'Antigravity';
  if (id === 'codex') return 'Codex';
  if (id === 'dsh') return 'DeepSeek Harness';
  return id;
}

function toolVendor(id) {
  if (id === 'antigravity') return 'Google';
  if (id === 'codex') return 'OpenAI';
  if (id === 'dsh') return 'DeepSeek';
  return 'Other';
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const full = path.join(DIST_DIR, rel);
  const resolved = path.resolve(full);
  if (!resolved.startsWith(DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  const target = fs.existsSync(resolved) && fs.statSync(resolved).isFile()
    ? resolved
    : path.join(DIST_DIR, 'index.html');
  if (!fs.existsSync(target)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Web UI not built yet. Run `npm run build` first.');
    return;
  }
  const ext = path.extname(target);
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable',
  });
  fs.createReadStream(target).pipe(res);
}

function isSameFilePath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

const isMainModule = Boolean(process.argv[1] && isSameFilePath(process.argv[1], fileURLToPath(import.meta.url)));

if (isMainModule) {
  let pricingReady = false;
  const pricingInitPromise = ensurePricingLoaded()
    .then(() => {
      pricingReady = true;
    })
    .catch((e) => {
      console.error('[token-board] pricing init failed:', e.message);
    });

  function isTrustedLocalRequest(req) {
    const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, '127.0.0.1', 'localhost']);
    const host = String(req.headers.host || '').toLowerCase();
    if (host && !allowedHosts.has(host)) {
      return false;
    }
    const allowedOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
    const origin = String(req.headers.origin || '').toLowerCase();
    if (origin && !allowedOrigins.has(origin)) {
      return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'tokenboard', pid: process.pid, version: '1.5.0', ready: pricingReady });
      }
      if (url.pathname.startsWith('/api/') && !isTrustedLocalRequest(req)) {
        return sendJson(res, 403, { error: 'Forbidden host or origin' });
      }
      if (url.pathname === '/api/meta' && req.method === 'GET') {
        await pricingInitPromise;
        return sendJson(res, 200, handleMeta());
      }
      if (url.pathname === '/api/dashboard' && req.method === 'GET') {
        return sendJson(res, 200, handleDashboard(url));
      }
      if (url.pathname === '/api/flow' && req.method === 'GET') {
        await pricingInitPromise;
        return sendJson(res, 200, handleFlow(url));
      }
      if (url.pathname === '/api/sessions' && req.method === 'GET') {
        return sendJson(res, 200, handleSessionsList(url));
      }
      if (url.pathname.startsWith('/api/sessions/') && req.method === 'GET') {
        const sid = decodeURIComponent(url.pathname.slice('/api/sessions/'.length));
        const detail = handleSessionDetail(sid);
        if (!detail) return sendJson(res, 404, { error: 'Session not found' });
        return sendJson(res, 200, detail);
      }
      if (url.pathname === '/api/menubar' && req.method === 'GET') {
        return sendJson(res, 200, handleMenubar());
      }
      if (url.pathname === '/api/heatmap' && req.method === 'GET') {
        return sendJson(res, 200, handleHeatmap(url));
      }
      if (url.pathname === '/api/pricing' && req.method === 'GET') {
        await pricingInitPromise;
        return sendJson(res, 200, handlePricing());
      }
      if (url.pathname === '/api/quota' && req.method === 'GET') {
        const db = getDb();
        if (url.searchParams.get('refresh') === '1') {
          const snap = await refreshQuotaSnapshot(db, loadConfig(), { forceCli: true });
          invalidateMenubarCache();
          materializeMenubarSnapshot(db);
          return sendJson(res, 200, snap);
        }
        return sendJson(res, 200, getCachedQuotaSnapshot(db));
      }
      if (url.pathname === '/api/config' && req.method === 'GET') {
        if (!isTrustedLocalRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
        return sendJson(res, 200, getPublicConfig());
      }
      if (url.pathname === '/api/config' && req.method === 'POST') {
        if (!isTrustedLocalRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json')) return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        const db = getDb();
        const prev = loadConfig();
        const body = await readJsonBody(req);

        // Guard against SSH flag injection & colliding onto another family device's name!
        if (Array.isArray(body.sshRemotes)) {
          for (const r of body.sshRemotes) {
            if (typeof r?.sshHost === 'string' && r.sshHost.trim().startsWith('-')) {
              return sendJson(res, 400, { error: 'Invalid sshHost value' });
            }
          }
        }
        const proposedName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 64) : prev.deviceName;
        if (proposedName && proposedName !== prev.deviceName) {
          const exists = db
            .prepare('SELECT 1 FROM calls WHERE device = ? AND device_id != ? LIMIT 1')
            .get(proposedName, prev.deviceId);
          if (exists) {
            return sendJson(res, 409, {
              error: `Device name "${proposedName}" already exists in the database. Choose a unique name to avoid colliding with another device.`,
            });
          }
          // If connected to Hub, validate rename with Hub FIRST so 409 conflicts never leave local/Hub diverged or deadlock sync!
          if (prev.hub.enabled && prev.hub.url && prev.hub.deviceToken) {
            try {
              await notifyHubRenameDevice(prev, proposedName);
              setMeta(db, 'pending_hub_rename_name', '');
            } catch (hubErr) {
              if (hubErr.statusCode === 409 || hubErr.statusCode === 400) {
                return sendJson(res, hubErr.statusCode, { error: hubErr.message });
              }
              if (hubErr.code === 'device_revoked') {
                saveConfig({
                  hub: {
                    enabled: false,
                    deviceToken: '',
                    status: 'revoked',
                    revokedReason: hubErr.message || 'Disconnected by Hub administrator',
                  },
                });
              } else {
                // Hub temporarily offline — queue rename for automatic retry on next sync
                queuePendingHubRename(db, proposedName);
              }
            }
          }
        }

        // Preserve hub credentials unless explicitly updated via join/disconnect endpoints
        const safePatch = {
          ...(typeof body.deviceName === 'string' ? { deviceName: proposedName || prev.deviceName } : {}),
          ...(body.hub && typeof body.hub.shareTitles === 'boolean' ? { hub: { shareTitles: body.hub.shareTitles } } : {}),
          ...(body.quota ? { quota: body.quota } : {}),
          ...(body.sshRemotes !== undefined ? { sshRemotes: body.sshRemotes } : {}),
        };
        const next = saveConfig(safePatch);

        let renamed = null;
        if (prev.deviceName !== next.deviceName) {
          renamed = renameDeviceById(db, next.deviceId, next.deviceName);
        }

        let privacySynced = null;
        if (prev.hub.shareTitles !== next.hub.shareTitles && next.hub.enabled && next.hub.url && next.hub.deviceToken) {
          try {
            privacySynced = await notifyHubPrivacyChange(db, next);
          } catch (e) {
            privacySynced = { ok: false, error: e.message };
          }
        }

        invalidateMenubarCache();
        materializeMenubarSnapshot(db);
        return sendJson(res, 200, { ok: true, config: getPublicConfig(), renamed, privacySynced });
      }
      if (url.pathname === '/api/cluster/join-invite' && req.method === 'POST') {
        if (!isTrustedLocalRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json')) return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        const db = getDb();
        const body = await readJsonBody(req);
        // Do NOT mutate config.json before join succeeds (prevents partial name split on error!)
        const prevCfg = loadConfig();
        const requestedName =
          typeof body.deviceName === 'string' && body.deviceName.trim()
            ? body.deviceName.trim().slice(0, 64)
            : prevCfg.deviceName;
        const requestedShareTitles =
          typeof body.shareTitles === 'boolean' ? body.shareTitles : prevCfg.hub.shareTitles;
        const candidateCfg = {
          ...prevCfg,
          deviceName: requestedName,
          hub: { ...prevCfg.hub, shareTitles: requestedShareTitles },
        };

        try {
          const joinRes = await joinHubWithInvite(candidateCfg, {
            inviteString: body.inviteString || '',
            url: body.url || '',
            inviteCode: body.inviteCode || '',
            shareTitles: requestedShareTitles,
          });
          const finalName = joinRes.deviceName || requestedName;
          const next = saveConfig({
            deviceName: finalName,
            hub: {
              enabled: true,
              url: joinRes.url,
              hubId: joinRes.hubId || '',
              hubName: joinRes.hubName || '',
              deviceToken: joinRes.deviceToken,
              shareTitles: requestedShareTitles,
              status: 'connected',
              revokedReason: '',
            },
          });
          if (finalName !== prevCfg.deviceName) {
            renameDeviceById(db, next.deviceId, finalName);
          }
          setMeta(db, 'pending_hub_rename_name', '');
          // Always reset push cursor on every successful join so a rejoined device (e.g. after purge) recovers history cleanly!
          // Hub UPSERT is idempotent with price lock, so unchanged existing rows are no-ops.
          setMeta(db, 'hub_push_rev', '-1');
          setMeta(db, 'hub_push_last_id', '');
          const prevHubId = getMeta(db, 'hub_last_identity', '');
          const nextHubIdentity = next.hub.hubId || next.hub.url;
          if (prevHubId !== nextHubIdentity) {
            setMeta(db, 'hub_last_identity', nextHubIdentity);
            setMeta(db, 'hub_pull_seq', '0');
          }
          invalidateMenubarCache();
          materializeMenubarSnapshot(db);
          return sendJson(res, 200, {
            ok: true,
            config: getPublicConfig(),
            hubName: joinRes.hubName,
            hubId: joinRes.hubId,
            devices: joinRes.devices || [],
          });
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
      }
      if (url.pathname === '/api/cluster/disconnect' && req.method === 'POST') {
        if (!isTrustedLocalRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (!ct.includes('application/json')) return sendJson(res, 415, { error: 'Content-Type must be application/json' });
        const db = getDb();
        const cfg = loadConfig();
        const body = await readJsonBody(req);
        const purgeHubData = Boolean(body.purgeHubData);
        const purgeLocalRemoteData = Boolean(body.purgeLocalRemoteData);
        const forceLocalOnly = Boolean(body.forceLocalOnly);

        const leaveRes = await leaveHub(cfg, { purgeHubData });
        // If user specifically asked to purge Hub data and Hub is unreachable, keep token & ask whether to retry or force local-only disconnect!
        if (purgeHubData && leaveRes.offline && !forceLocalOnly) {
          return sendJson(res, 200, {
            ok: false,
            hubOffline: true,
            leaveRes,
            config: getPublicConfig(),
            purgedLocalCalls: 0,
            error: `Hub is unreachable (${leaveRes.error}), so your Hub history could not be deleted yet. Retry when online, or disconnect locally anyway.`,
          });
        }

        saveConfig({
          hub: {
            enabled: false,
            deviceToken: '',
            status: 'disconnected',
            revokedReason: '',
          },
        });
        setMeta(db, 'pending_hub_rename_name', '');

        let purgedLocalCalls = 0;
        if (purgeLocalRemoteData) {
          purgedLocalCalls = purgeRemoteDevicesData(db, cfg.deviceId).callsDeleted;
          setMeta(db, 'hub_pull_seq', '0');
        }

        invalidateMenubarCache();
        materializeMenubarSnapshot(db);
        return sendJson(res, 200, {
          ok: true,
          config: getPublicConfig(),
          leaveRes,
          purgedLocalCalls,
        });
      }
      if (url.pathname === '/api/cluster/test' && req.method === 'POST') {
        if (!isTrustedLocalRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
        const cfg = loadConfig();
        if (!cfg.hub.url || !cfg.hub.deviceToken) {
          return sendJson(res, 400, { ok: false, error: 'Not connected to any Family Hub' });
        }
        const result = await testHubConnection(cfg.hub.url, cfg.hub.deviceToken);
        if (!result.ok && result.code === 'device_revoked') {
          saveConfig({
            hub: {
              enabled: false,
              deviceToken: '',
              status: 'revoked',
              revokedReason: result.error || 'Disconnected by Hub administrator',
            },
          });
        }
        return sendJson(res, result.ok ? 200 : 502, result);
      }
      if (url.pathname === '/api/sync' && req.method === 'POST') {
        if (!isTrustedLocalRequest(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
        await pricingInitPromise;
        const forceFull = url.searchParams.get('force') === '1';
        const refreshPricing = url.searchParams.get('refreshPricing') === '1';
        const result = await runSync({ forceFull, refreshPricing });
        return sendJson(res, 200, result);
      }
      serveStatic(req, res, url.pathname);
    } catch (err) {
      console.error('[token-board] error:', err);
      sendJson(res, 500, { error: err.message });
    }
  });

  // Bind HTTP listener immediately so /api/health responds in <50ms before slow pricing/sync work!
  server.listen(PORT, HOST, () => {
    console.log(`\n  TokenBoard running at http://${HOST}:${PORT}${NO_BG_SYNC ? ' (on-demand mode)' : ''}\n`);
    if (!NO_BG_SYNC) {
      pricingInitPromise.then(() => {
        void runSync().catch((e) => console.error('[token-board] startup sync failed:', e.message));
      });
      setInterval(() => {
        void runSync().catch((e) => console.error('[token-board] periodic sync failed:', e.message));
      }, 5 * 60_000).unref();
    }
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => {
      closeDb({ truncateWal: true });
      process.exit(0);
    });
    setTimeout(() => {
      closeDb({ truncateWal: false });
      process.exit(0);
    }, 1500).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
