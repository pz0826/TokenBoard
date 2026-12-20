import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { bumpDataRev, getDataRev, getDb, localDateStr } from './db.mjs';

const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
const FALLBACK_RETRY_TTL_MS = 10 * 60 * 1000;

// Built-in explicit overrides / fallbacks for known models when upstream LiteLLM lacks a bare entry.
const BUILTIN_PRICES = {
  'gemini-4-carbon': {
    input: 4e-6, output: 20e-6, cacheRead: 0.2e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'gemini-4-neon': {
    input: 3e-6, output: 15e-6, cacheRead: 0.15e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'gemini-4-argon': {
    input: 2e-6, output: 10e-6, cacheRead: 0.1e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'gemini-4-hydrogen': {
    input: 0.5e-6, output: 3e-6, cacheRead: 0.025e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'gemini-4-helium': {
    input: 1.5e-6, output: 7.5e-6, cacheRead: 0.075e-6, cacheWrite: 0, cacheWriteExplicit: false,
    priorityMultiplier: 1.8, flexMultiplier: 0.5,
  },
  'gemini-3.1-pro-preview': {
    input: 2e-6, output: 12e-6, cacheRead: 0.2e-6, cacheWrite: 0, cacheWriteExplicit: false,
    tier: { threshold: 200_000, input: 4e-6, output: 18e-6, cacheRead: 0.4e-6, cacheWrite: 0 },
  },
  'gemini-3.8-flash': {
    input: 0.5e-6, output: 3e-6, cacheRead: 0.05e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'gemini-3-flash': {
    input: 0.5e-6, output: 3e-6, cacheRead: 0.05e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'claude-sonnet-4-6': {
    input: 3e-6, output: 15e-6, cacheRead: 0.3e-6, cacheWrite: 3.75e-6, cacheWriteExplicit: true,
    tier: { threshold: 200_000, input: 6e-6, output: 22.5e-6, cacheRead: 0.6e-6, cacheWrite: 7.5e-6 },
  },
  'claude-opus-4-6': {
    input: 5e-6, output: 25e-6, cacheRead: 0.5e-6, cacheWrite: 6.25e-6, cacheWriteExplicit: true,
  },
  'deepseek-flash': {
    input: 0.28e-6, output: 0.42e-6, cacheRead: 0.028e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'deepseek-chat': {
    input: 0.28e-6, output: 0.42e-6, cacheRead: 0.028e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
  'deepseek-reasoner': {
    input: 0.28e-6, output: 0.42e-6, cacheRead: 0.028e-6, cacheWrite: 0, cacheWriteExplicit: false,
  },
};

const MODEL_ALIASES = {
  'gemini-3.1-pro-high': 'gemini-3.1-pro-preview',
  'gemini-3.1-pro-low': 'gemini-3.1-pro-preview',
  'gemini-3.8-flash-high': 'gemini-3.8-flash',
  'gemini-3.8-flash-medium': 'gemini-3.8-flash',
  'gemini-3.8-flash-low': 'gemini-3.8-flash',
  'gemini-3-flash-a': 'gemini-3-flash',
  'gemini-3-flash-d': 'gemini-3-flash',
  'claude-opus-4-6-thinking': 'claude-opus-4-6',
  'claude-sonnet-4-6-thinking': 'claude-sonnet-4-6',
};

const PRICING_LOOKUP_ALIASES = {
  'codex-auto-review': 'gpt-5.6-luna',
};

const TIER_SUFFIX_RE = /_above_(\d+)k_tokens$/;

let activeSnapshot = null; // { effectiveDate, fetchedAt, source, map: Map<string, PriceEntry> }

export function hasPricingLoaded() {
  return Boolean(activeSnapshot && activeSnapshot.map.size > 0);
}

export function encodePricesJson(catalogObj) {
  const raw = JSON.stringify(catalogObj);
  const gz = zlib.gzipSync(Buffer.from(raw, 'utf8'), { level: 9 }).toString('base64');
  return 'gz:' + gz;
}

export function decodePricesJson(rawStr) {
  if (typeof rawStr === 'string' && rawStr.startsWith('gz:')) {
    const buf = zlib.gunzipSync(Buffer.from(rawStr.slice(3), 'base64'));
    return JSON.parse(buf.toString('utf8'));
  }
  return JSON.parse(rawStr);
}

function hashCatalog(catalogObj) {
  return crypto.createHash('sha256').update(JSON.stringify(catalogObj)).digest('hex');
}

export function compressExistingPricingSnapshots(db) {
  const rows = db.prepare('SELECT effective_date, prices_json FROM pricing_snapshots').all();
  let compressed = 0;
  let bytesSaved = 0;
  const stmt = db.prepare('UPDATE pricing_snapshots SET prices_json = ? WHERE effective_date = ?');
  for (const r of rows) {
    if (typeof r.prices_json === 'string' && !r.prices_json.startsWith('gz:')) {
      const parsed = JSON.parse(r.prices_json);
      const encoded = encodePricesJson(parsed);
      bytesSaved += Math.max(0, r.prices_json.length - encoded.length);
      stmt.run(encoded, r.effective_date);
      compressed++;
    }
  }
  return { compressed, bytesSaved };
}

function normalizePriceEntry(entry) {
  const input = Number(entry.input) || 0;
  const output = Number(entry.output) || 0;
  const cacheRead = Number(entry.cacheRead) || 0;
  const cacheWrite = Number(entry.cacheWrite) || 0;
  const priorityMultiplier =
    typeof entry.priorityMultiplier === 'number' && Number.isFinite(entry.priorityMultiplier) && entry.priorityMultiplier > 0
      ? entry.priorityMultiplier
      : 1;
  const ultrafastMultiplier =
    typeof entry.ultrafastMultiplier === 'number' && Number.isFinite(entry.ultrafastMultiplier) && entry.ultrafastMultiplier > 0
      ? entry.ultrafastMultiplier
      : 1;
  const flexMultiplier =
    typeof entry.flexMultiplier === 'number' && Number.isFinite(entry.flexMultiplier) && entry.flexMultiplier > 0
      ? entry.flexMultiplier
      : 1;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWriteExplicit: Boolean(entry.cacheWriteExplicit),
    priorityMultiplier,
    ultrafastMultiplier,
    flexMultiplier,
    tierPricingAvailable: Boolean(entry.tierPricingAvailable ?? true),
    ...(entry.tier ? { tier: entry.tier } : {}),
  };
}

export function normalizeModelName(raw) {
  if (!raw) return 'unknown';
  let m = String(raw).trim();
  // Strip common provider prefixes
  m = m.replace(/^(openrouter\/|vertex_ai\/|gemini\/|google\/|openai\/|anthropic\/|deepseek\/)/i, '');
  m = m.replace(/^(google\/|openai\/|anthropic\/|deepseek\/)/i, '');
  const lower = m.toLowerCase();
  if (MODEL_ALIASES[lower]) return MODEL_ALIASES[lower];
  return lower;
}

export function inferVendor(model) {
  const m = (model || '').toLowerCase();
  if (m.includes('gemini') || m.includes('gemma')) return 'Google';
  if (m.includes('gpt') || m.includes('codex') || /^o[134](-|$)/.test(m)) return 'OpenAI';
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) return 'Anthropic';
  if (m.includes('deepseek')) return 'DeepSeek';
  if (m.includes('qwen')) return 'Alibaba';
  if (m.includes('kimi') || m.includes('moonshot')) return 'Moonshot';
  if (m.includes('grok')) return 'xAI';
  if (m.includes('glm') || m.includes('zhipu')) return 'Zhipu';
  return 'Other';
}

export function displayModelName(model) {
  const m = normalizeModelName(model);
  if (m === 'codex-auto-review') return 'Codex Auto Review';
  if (m.startsWith('gpt-')) {
    return m
      .replace(/^gpt-/, 'GPT-')
      .replace(/-([a-z])/g, (_, c) => ` ${c.toUpperCase()}`);
  }
  if (m.startsWith('claude-')) {
    return m
      .replace(/^claude-/, 'Claude ')
      .replace(/-(\d+)-(\d+)/g, ' $1.$2')
      .replace(/-([a-z])/g, (_, c) => ` ${c.toUpperCase()}`);
  }
  if (m.startsWith('gemini-')) {
    return m
      .replace(/^gemini-/, 'Gemini ')
      .replace(/-tiered-high$/, ' (High)')
      .replace(/-tiered-low$/, ' (Low)')
      .replace(/-preview$/, '')
      .replace(/-([a-z])/g, (_, c) => ` ${c.toUpperCase()}`);
  }
  if (m.startsWith('deepseek-')) {
    return m.replace(/^deepseek-/, 'DeepSeek ').replace(/-([a-z])/g, (_, c) => ` ${c.toUpperCase()}`);
  }
  return m;
}

function extractTierFromLitellm(entry) {
  let threshold = 0;
  let tier = null;
  for (const [k, v] of Object.entries(entry)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const m = k.match(TIER_SUFFIX_RE);
    if (!m) continue;
    const th = Number(m[1]) * 1000;
    if (!tier || th < threshold) {
      threshold = th;
      tier = tier || { threshold: th };
    }
    if (k.startsWith('input_cost_per_token')) tier.input = v;
    else if (k.startsWith('output_cost_per_token')) tier.output = v;
    else if (k.startsWith('cache_read_input_token_cost')) tier.cacheRead = v;
    else if (k.startsWith('cache_creation_input_token_cost')) tier.cacheWrite = v;
  }
  if (tier && (tier.input !== undefined || tier.output !== undefined)) {
    return {
      threshold: tier.threshold,
      input: tier.input ?? entry.input_cost_per_token ?? 0,
      output: tier.output ?? entry.output_cost_per_token ?? 0,
      cacheRead: tier.cacheRead ?? entry.cache_read_input_token_cost ?? 0,
      cacheWrite: tier.cacheWrite ?? entry.cache_creation_input_token_cost ?? 0,
    };
  }
  return undefined;
}

function resolveLitellmEntry(rawObj, rawKey, lowerIndex) {
  let curKey = rawKey;
  let cur = rawObj[curKey];
  const seen = new Set([curKey.toLowerCase()]);
  let overrides = null;

  for (let depth = 0; depth < 6; depth++) {
    if (!cur || typeof cur !== 'object') return null;
    if (typeof cur.alias_of !== 'string' || !cur.alias_of.trim()) {
      return overrides ? { ...cur, ...overrides } : cur;
    }
    const { alias_of: targetRaw, ...rest } = cur;
    if (Object.keys(rest).length > 0) {
      overrides = overrides ? { ...rest, ...overrides } : rest;
    }
    const target = targetRaw.trim();
    const nextKey = Object.prototype.hasOwnProperty.call(rawObj, target)
      ? target
      : lowerIndex.get(target.toLowerCase());
    if (!nextKey || seen.has(nextKey.toLowerCase())) return null;
    seen.add(nextKey.toLowerCase());
    curKey = nextKey;
    cur = rawObj[curKey];
  }
  return null;
}

export function parseLitellmCatalog(rawObj) {
  const map = {};
  // Prioritize direct maker prefixes over resellers
  const priority = (key) => {
    const k = key.toLowerCase();
    if (!k.includes('/')) return 0;
    if (/^(openai|anthropic|gemini|google|deepseek)\//.test(k)) return 1;
    if (/^(vertex_ai|openrouter)\//.test(k)) return 2;
    return 3;
  };

  const keys = Object.keys(rawObj).sort((a, b) => priority(a) - priority(b));
  const lowerIndex = new Map();
  for (const k of keys) {
    const lk = k.toLowerCase();
    if (!lowerIndex.has(lk)) lowerIndex.set(lk, k);
  }

  for (const rawKey of keys) {
    const entry = resolveLitellmEntry(rawObj, rawKey, lowerIndex);
    if (!entry || typeof entry !== 'object') continue;
    const input = Number(entry.input_cost_per_token);
    const output = Number(entry.output_cost_per_token);
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
    if (input === 0 && output === 0) continue;

    const bare = rawKey.toLowerCase().replace(/^(openrouter\/|vertex_ai\/|gemini\/|google\/|openai\/|anthropic\/|deepseek\/)+/, '');
    if (!bare || map[bare]) continue;

    const hasExplicitCW = typeof entry.cache_creation_input_token_cost === 'number' && entry.cache_creation_input_token_cost > 0;
    const cacheRead =
      typeof entry.cache_read_input_token_cost === 'number' && Number.isFinite(entry.cache_read_input_token_cost)
        ? entry.cache_read_input_token_cost
        : input * (/claude|anthropic/i.test(bare) ? 0.1 : 0.1);
    const cacheWrite = hasExplicitCW
      ? entry.cache_creation_input_token_cost
      : /claude|anthropic/i.test(bare)
        ? input * 1.25
        : 0;

    const tier = extractTierFromLitellm(entry);
    const priIn = typeof entry.input_cost_per_token_priority === 'number' ? entry.input_cost_per_token_priority : null;
    const ultraIn = typeof entry.input_cost_per_token_ultrafast === 'number' ? entry.input_cost_per_token_ultrafast : null;
    const flexIn = typeof entry.input_cost_per_token_flex === 'number' ? entry.input_cost_per_token_flex : null;
    const priorityMultiplier = priIn && input > 0 ? +(priIn / input).toFixed(4) : 1;
    const ultrafastMultiplier = ultraIn && input > 0 ? +(ultraIn / input).toFixed(4) : 1;
    const flexMultiplier = flexIn && input > 0 ? +(flexIn / input).toFixed(4) : 1;

    map[bare] = normalizePriceEntry({
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWriteExplicit: hasExplicitCW || /claude|anthropic/i.test(bare),
      priorityMultiplier,
      ultrafastMultiplier,
      flexMultiplier,
      tierPricingAvailable: true,
      ...(tier ? { tier } : {}),
    });
  }

  // Merge built-in fallbacks ONLY if absent (never clobber fresh upstream rates)
  for (const [k, v] of Object.entries(BUILTIN_PRICES)) {
    if (!map[k]) map[k] = normalizePriceEntry(v);
  }
  return map;
}

export function convertLocalCacheCatalog(raw) {
  const prices = raw?.prices || raw?.data || raw || {};
  const converted = {};
  for (const [k, v] of Object.entries(prices)) {
    if (!v || typeof v !== 'object') continue;
    const input = typeof v.inputCostPerToken === 'number' ? v.inputCostPerToken : Number(v.input_cost_per_token);
    const output = typeof v.outputCostPerToken === 'number' ? v.outputCostPerToken : Number(v.output_cost_per_token);
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
    if (input === 0 && output === 0) continue;

    const bare = k.toLowerCase().replace(/^(openrouter\/|vertex_ai\/|gemini\/|google\/|openai\/|anthropic\/|deepseek\/)+/, '');
    if (!bare || converted[bare]) continue;

    const priIn =
      typeof v.priorityInputCostPerToken === 'number'
        ? v.priorityInputCostPerToken
        : typeof v.input_cost_per_token_priority === 'number'
          ? v.input_cost_per_token_priority
          : null;
    const ultraIn =
      typeof v.ultrafastInputCostPerToken === 'number'
        ? v.ultrafastInputCostPerToken
        : typeof v.input_cost_per_token_ultrafast === 'number'
          ? v.input_cost_per_token_ultrafast
          : null;
    const flexIn =
      typeof v.flexInputCostPerToken === 'number'
        ? v.flexInputCostPerToken
        : typeof v.input_cost_per_token_flex === 'number'
          ? v.input_cost_per_token_flex
          : null;

    const priorityMultiplier =
      typeof v.priorityMultiplier === 'number' && v.priorityMultiplier > 0
        ? v.priorityMultiplier
        : priIn && input > 0
          ? +(priIn / input).toFixed(4)
          : 1;
    const ultrafastMultiplier =
      typeof v.ultrafastMultiplier === 'number' && v.ultrafastMultiplier > 0
        ? v.ultrafastMultiplier
        : ultraIn && input > 0
          ? +(ultraIn / input).toFixed(4)
          : 1;
    const flexMultiplier =
      typeof v.flexMultiplier === 'number' && v.flexMultiplier > 0
        ? v.flexMultiplier
        : flexIn && input > 0
          ? +(flexIn / input).toFixed(4)
          : 1;

    const hasTierMeta =
      typeof v.priorityMultiplier === 'number' ||
      typeof v.ultrafastMultiplier === 'number' ||
      typeof v.flexMultiplier === 'number' ||
      priIn !== null ||
      ultraIn !== null ||
      flexIn !== null;

    const cacheRead = v.cacheReadCostPerToken ?? v.cache_read_input_token_cost ?? 0;
    const cacheWriteExplicit = Boolean(v.cacheWriteCostIsExplicit || v.cacheWriteExplicit);
    const cacheWrite = cacheWriteExplicit ? (v.cacheWriteCostPerToken ?? v.cache_creation_input_token_cost ?? 0) : 0;

    converted[bare] = normalizePriceEntry({
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWriteExplicit,
      priorityMultiplier,
      ultrafastMultiplier,
      flexMultiplier,
      tierPricingAvailable: hasTierMeta,
      ...(v.longContextTier
        ? {
            tier: {
              threshold: v.longContextTier.thresholdTokens,
              input: v.longContextTier.inputCostPerToken,
              output: v.longContextTier.outputCostPerToken,
              cacheRead: v.longContextTier.cacheReadCostPerToken ?? cacheRead,
              cacheWrite: v.longContextTier.cacheWriteCostPerToken ?? 0,
            },
          }
        : v.tier
          ? { tier: v.tier }
          : {}),
    });
  }
  for (const [k, v] of Object.entries(BUILTIN_PRICES)) {
    if (!converted[k]) converted[k] = normalizePriceEntry(v);
  }
  return converted;
}

export async function ensurePricingLoaded(forceRefresh = false, dbOverride = null) {
  const nowCheck = Date.now();
  // Fast in-memory reuse: 24h for litellm-live, 10m for fallback snapshots so live tier multipliers auto-recover!
  if (!forceRefresh && !dbOverride && activeSnapshot) {
    const ttl = activeSnapshot.source === 'litellm-live' ? REFRESH_TTL_MS : FALLBACK_RETRY_TTL_MS;
    if (nowCheck - activeSnapshot.fetchedAt < ttl) return activeSnapshot;
  }

  const db = dbOverride || getDb();
  const today = localDateStr(nowCheck);
  const latestRow = db
    .prepare('SELECT effective_date, fetched_at, source, prices_json FROM pricing_snapshots ORDER BY effective_date DESC LIMIT 1')
    .get();

  const rowTtl = latestRow?.source === 'litellm-live' ? REFRESH_TTL_MS : FALLBACK_RETRY_TTL_MS;
  const isFresh =
    !forceRefresh &&
    latestRow &&
    nowCheck - latestRow.fetched_at < rowTtl;

  if (isFresh) {
    const parsed = decodePricesJson(latestRow.prices_json);
    activeSnapshot = {
      effectiveDate: latestRow.effective_date,
      fetchedAt: latestRow.fetched_at,
      source: latestRow.source,
      map: new Map(Object.entries(parsed)),
    };
    return activeSnapshot;
  }

  // Try fetching fresh LiteLLM pricing JSON over HTTPS
  let catalog = null;
  let source = 'litellm-live';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const res = await fetch(LITELLM_URL, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const raw = await res.json();
      catalog = parseLitellmCatalog(raw);
    }
  } catch {
    // Fallback below
  }

  // Fallback 1: prefer our own previously fetched litellm-live DB snapshot (retains service-tier multipliers!)
  if (!catalog && latestRow && latestRow.source === 'litellm-live') {
    const parsed = decodePricesJson(latestRow.prices_json);
    activeSnapshot = {
      effectiveDate: latestRow.effective_date,
      fetchedAt: latestRow.fetched_at,
      source: latestRow.source,
      map: new Map(Object.entries(parsed)),
    };
    return activeSnapshot;
  }

  // Fallback 2: check local codeburn litellm cache if present (zero network needed in sandbox/offline)
  if (!catalog) {
    const cbCache = path.join(os.homedir(), '.cache', 'codeburn', 'litellm-pricing.json');
    if (fs.existsSync(cbCache)) {
      try {
        const raw = JSON.parse(fs.readFileSync(cbCache, 'utf8'));
        catalog = convertLocalCacheCatalog(raw);
        source = 'local-litellm-cache';
      } catch {}
    }
  }

  // Fallback 3: any previous DB snapshot or built-in table
  if (!catalog) {
    if (latestRow) {
      const parsed = decodePricesJson(latestRow.prices_json);
      activeSnapshot = {
        effectiveDate: latestRow.effective_date,
        fetchedAt: latestRow.fetched_at,
        source: latestRow.source,
        map: new Map(Object.entries(parsed)),
      };
      return activeSnapshot;
    }
    catalog = Object.fromEntries(Object.entries(BUILTIN_PRICES).map(([k, v]) => [k, normalizePriceEntry(v)]));
    source = 'builtin-fallback';
  }

  const now = Date.now();
  const encodedCatalog = encodePricesJson(catalog);

  // Deduplicate identical consecutive snapshots by content hash so daily snapshots never bloat SQLite
  let savedDate = today;
  if (latestRow && latestRow.source === source) {
    try {
      const prevParsed = decodePricesJson(latestRow.prices_json);
      if (hashCatalog(prevParsed) === hashCatalog(catalog)) {
        savedDate = latestRow.effective_date;
        db.prepare(`
          UPDATE pricing_snapshots
          SET fetched_at = ?, models_count = ?, prices_json = ?
          WHERE effective_date = ?
        `).run(now, Object.keys(catalog).length, encodedCatalog, savedDate);
      }
    } catch {}
  }

  if (savedDate === today) {
    db.prepare(`
      INSERT INTO pricing_snapshots (effective_date, fetched_at, source, models_count, prices_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(effective_date) DO UPDATE SET
        fetched_at = excluded.fetched_at,
        source = excluded.source,
        models_count = excluded.models_count,
        prices_json = excluded.prices_json
    `).run(today, now, source, Object.keys(catalog).length, encodedCatalog);
  }

  activeSnapshot = {
    effectiveDate: savedDate,
    fetchedAt: now,
    source,
    map: new Map(Object.entries(catalog)),
  };
  return activeSnapshot;
}

export function getActivePricingMeta() {
  if (!activeSnapshot) return { effectiveDate: null, fetchedAt: null, source: 'unloaded', modelsCount: 0 };
  return {
    effectiveDate: activeSnapshot.effectiveDate,
    fetchedAt: activeSnapshot.fetchedAt,
    source: activeSnapshot.source,
    modelsCount: activeSnapshot.map.size,
  };
}

export function lookupPrice(model, priceMap = activeSnapshot?.map) {
  if (!priceMap) return null;
  const rawNorm = normalizeModelName(model);
  const m = PRICING_LOOKUP_ALIASES[rawNorm] || rawNorm;
  if (priceMap.has(m)) return { key: m, rate: priceMap.get(m) };

  // Strip effort/tier suffixes like `-tiered-high`, `-high`, `-low`, `-medium`, `-thinking`
  const stripped = m
    .replace(/-tiered-(high|medium|low)$/, '')
    .replace(/-(high|medium|low|thinking)$/, '');
  if (priceMap.has(stripped)) return { key: stripped, rate: priceMap.get(stripped) };

  // Try dotted vs hyphenated Claude versions (e.g. claude-sonnet-4.6 <-> claude-sonnet-4-6)
  const dotted = stripped.replace(/-(\d+)-(\d+)$/, '-$1.$2');
  if (priceMap.has(dotted)) return { key: dotted, rate: priceMap.get(dotted) };
  const hyphenated = stripped.replace(/-(\d+)\.(\d+)$/, '-$1-$2');
  if (priceMap.has(hyphenated)) return { key: hyphenated, rate: priceMap.get(hyphenated) };

  // Longest prefix fallback (safe for dated snapshots like gpt-6.2-sol-2026-08-01)
  let bestKey = null;
  for (const k of priceMap.keys()) {
    if (m.startsWith(k + '-') || stripped.startsWith(k + '-')) {
      if (!bestKey || k.length > bestKey.length) bestKey = k;
    }
  }
  if (bestKey) return { key: bestKey, rate: priceMap.get(bestKey) };

  if (BUILTIN_PRICES[stripped]) return { key: stripped, rate: BUILTIN_PRICES[stripped] };
  return null;
}

function unpricedRateSummary(serviceTier) {
  if (serviceTier === 'priority' || serviceTier === 'fast') return 'unpriced · Fast';
  if (serviceTier === 'ultrafast') return 'unpriced · Ultrafast';
  if (serviceTier === 'flex') return 'unpriced · Flex';
  return 'unpriced';
}

function serviceTierFromUnpricedSummary(summary) {
  const s = String(summary || '');
  if (s.includes('Ultrafast')) return 'ultrafast';
  if (s.includes('Fast')) return 'priority';
  if (s.includes('Flex')) return 'flex';
  return 'standard';
}

export function calculateCallCost({ model, inputUncached, cacheRead, cacheWrite, outputVisible, reasoning, serviceTier = 'standard' }) {
  const found = lookupPrice(model);
  if (!found) {
    return {
      costUsd: 0,
      cacheSavedUsd: 0,
      unpriced: true,
      pricingDate: activeSnapshot?.effectiveDate || localDateStr(Date.now()),
      rateSummary: unpricedRateSummary(serviceTier),
    };
  }
  const { rate } = found;
  const promptTotal = inputUncached + cacheRead + cacheWrite;
  const useTier = rate.tier && promptTotal > rate.tier.threshold;
  let mult = 1;
  let tierTag = '';
  if (serviceTier === 'priority' || serviceTier === 'fast') {
    mult = rate.priorityMultiplier && rate.priorityMultiplier > 1 ? rate.priorityMultiplier : 1;
    if (mult > 1) tierTag = ` · Fast ${mult}x`;
  } else if (serviceTier === 'ultrafast') {
    mult = rate.ultrafastMultiplier && rate.ultrafastMultiplier > 1 ? rate.ultrafastMultiplier : 1;
    if (mult > 1) tierTag = ` · Ultrafast ${mult}x`;
  } else if (serviceTier === 'flex') {
    mult = rate.flexMultiplier && rate.flexMultiplier > 0 && rate.flexMultiplier < 1 ? rate.flexMultiplier : 1;
    if (mult < 1) tierTag = ` · Flex ${mult}x`;
  }

  const inRate = (useTier ? rate.tier.input : rate.input) * mult;
  const outRate = (useTier ? rate.tier.output : rate.output) * mult;
  const crRate = (useTier ? rate.tier.cacheRead : rate.cacheRead) * mult;
  const cwRate = (rate.cacheWriteExplicit
    ? (useTier ? rate.tier.cacheWrite : rate.cacheWrite)
    : (useTier ? rate.tier.input : rate.input)) * mult;

  const billableOut = outputVisible + reasoning;
  const costUsd =
    inputUncached * inRate +
    cacheRead * crRate +
    cacheWrite * cwRate +
    billableOut * outRate;

  const cacheSavedUsd = Math.max(0, cacheRead * (inRate - crRate));

  const fmtM = (r) => `$${(r * 1e6).toFixed(r * 1e6 < 1 ? 3 : 2)}/M`;
  const rateSummary = `${fmtM(inRate)} in · ${fmtM(crRate)} cache · ${fmtM(outRate)} out${useTier ? ` (>${Math.round(rate.tier.threshold / 1000)}k)` : ''}${tierTag}`;

  return {
    costUsd,
    cacheSavedUsd,
    unpriced: false,
    pricingDate: activeSnapshot?.effectiveDate || localDateStr(Date.now()),
    rateSummary,
  };
}

/**
 * Re-prices ONLY previously unpriced (`unpriced = 1`) calls whose model now resolves to a valid rate.
 * Strictly preserves already-priced (`unpriced = 0`) historical rows!
 */
export function backfillUnpricedCalls(db, { deviceId = '' } = {}) {
  if (!hasPricingLoaded()) return 0;
  const rows = deviceId
    ? db
        .prepare(
          `SELECT id, model, rate_summary, input_uncached, cache_read, cache_write, output_visible, reasoning
           FROM calls WHERE unpriced = 1 AND model != 'unknown' AND (device_id = ? OR device_id = '')`
        )
        .all(deviceId)
    : db
        .prepare(
          `SELECT id, model, rate_summary, input_uncached, cache_read, cache_write, output_visible, reasoning
           FROM calls WHERE unpriced = 1 AND model != 'unknown'`
        )
        .all();

  if (!rows.length) return 0;

  const updates = [];
  for (const r of rows) {
    const priced = calculateCallCost({
      model: r.model,
      inputUncached: r.input_uncached,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      outputVisible: r.output_visible,
      reasoning: r.reasoning,
      serviceTier: serviceTierFromUnpricedSummary(r.rate_summary),
    });
    if (!priced.unpriced) {
      updates.push({ id: r.id, priced });
    }
  }
  if (!updates.length) return 0;

  const stmt = db.prepare(`
    UPDATE calls
    SET cost_usd = ?, cache_saved_usd = ?, unpriced = 0, pricing_date = ?, rate_summary = ?, sync_rev = ?
    WHERE id = ? AND unpriced = 1
  `);

  let changed = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const nextRev = getDataRev(db) + 1;
    for (const u of updates) {
      const info = stmt.run(
        u.priced.costUsd,
        u.priced.cacheSavedUsd,
        u.priced.pricingDate,
        u.priced.rateSummary,
        nextRev,
        u.id
      );
      changed += Number(info?.changes || 0);
    }
    if (changed > 0) bumpDataRev(db);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
  return changed;
}

export function decomposeModelCost(model, { inputUncached = 0, cacheRead = 0, cacheWrite = 0, outputVisible = 0, reasoning = 0, totalCostUsd = 0 }) {
  if (totalCostUsd <= 0) return { inputCost: 0, cacheReadCost: 0, cacheWriteCost: 0, outputCost: 0 };
  const found = lookupPrice(model);
  const billOut = outputVisible + reasoning;
  if (!found) {
    const tot = Math.max(1, inputUncached + cacheRead + cacheWrite + billOut);
    return {
      inputCost: (totalCostUsd * inputUncached) / tot,
      cacheReadCost: (totalCostUsd * cacheRead) / tot,
      cacheWriteCost: (totalCostUsd * cacheWrite) / tot,
      outputCost: (totalCostUsd * billOut) / tot,
    };
  }
  const r = found.rate;
  const cwRate = r.cacheWriteExplicit ? r.cacheWrite : r.input;
  const rawIn = inputUncached * r.input;
  const rawCr = cacheRead * r.cacheRead;
  const rawCw = cacheWrite * cwRate;
  const rawOut = billOut * r.output;
  const rawSum = rawIn + rawCr + rawCw + rawOut;
  if (rawSum <= 0) return { inputCost: totalCostUsd, cacheReadCost: 0, cacheWriteCost: 0, outputCost: 0 };
  const scale = totalCostUsd / rawSum;
  return {
    inputCost: rawIn * scale,
    cacheReadCost: rawCr * scale,
    cacheWriteCost: rawCw * scale,
    outputCost: rawOut * scale,
  };
}

export function listPricingForModels(models) {
  const results = [];
  for (const m of models) {
    const found = lookupPrice(m);
    if (!found) {
      results.push({ model: m, displayName: displayModelName(m), vendor: inferVendor(m), found: false });
      continue;
    }
    const r = found.rate;
    results.push({
      model: m,
      matchedKey: found.key,
      displayName: displayModelName(m),
      vendor: inferVendor(m),
      found: true,
      inputPerM: +(r.input * 1e6).toFixed(4),
      cacheReadPerM: +(r.cacheRead * 1e6).toFixed(4),
      cacheWritePerM: r.cacheWriteExplicit ? +(r.cacheWrite * 1e6).toFixed(4) : null,
      outputPerM: +(r.output * 1e6).toFixed(4),
      tier: r.tier
        ? {
            threshold: r.tier.threshold,
            inputPerM: +(r.tier.input * 1e6).toFixed(4),
            cacheReadPerM: +(r.tier.cacheRead * 1e6).toFixed(4),
            outputPerM: +(r.tier.output * 1e6).toFixed(4),
          }
        : null,
      effectiveDate: activeSnapshot?.effectiveDate,
      source: activeSnapshot?.source,
    });
  }
  return results;
}
