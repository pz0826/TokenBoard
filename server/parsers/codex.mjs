import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { normalizeModelName, inferVendor, calculateCallCost } from '../pricing.mjs';
import { localDateStr, localHourStr } from '../db.mjs';

function walkCodexFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkCodexFiles(p, out);
    else if (e.isFile() && (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst'))) out.push(p);
  }
  return out;
}

function loadSessionIndexTitles(codexDir) {
  const map = new Map();
  const idxPath = path.join(codexDir, 'session_index.jsonl');
  if (!fs.existsSync(idxPath)) return map;
  try {
    const lines = fs.readFileSync(idxPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.id && obj.thread_name) map.set(obj.id, String(obj.thread_name).trim());
      } catch {}
    }
  } catch {}
  return map;
}

function cleanTitle(raw) {
  if (!raw) return '';
  let s = String(raw).replace(/\s+/g, ' ').trim();
  if (s.length > 72) s = s.slice(0, 72).trimEnd() + '…';
  return s;
}

export function extractProjectFromCwd(cwd) {
  if (!cwd) return 'Codex Quick Chat';
  const norm = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return 'Codex Quick Chat';
  if (
    /\/Documents\/Codex\/\d{4}-\d{2}-\d{2}(\/|$)/i.test(norm) ||
    /\/\.codex\/(scratch|playground|worktrees)(\/|$)/i.test(norm)
  ) {
    return 'Codex Quick Chat';
  }
  if (/\/\.gemini\/antigravity\/(brain\/[^/]+\/)?scratch(\/|$)/i.test(norm)) {
    return 'Antigravity Quick Chat';
  }
  // Group batch runs inside /tmp/<suite>/<case> or Windows AppData/Local/Temp/<suite>
  const tmpMatch = norm.match(/^\/(?:private\/)?(?:var\/)?tmp\/([^/]+)(?:\/|$)/);
  if (tmpMatch) {
    return tmpMatch[1];
  }
  const winTmpMatch = norm.match(/\/AppData\/Local\/Temp\/([^/]+)(?:\/|$)/i);
  if (winTmpMatch) {
    return winTmpMatch[1];
  }
  if (norm === '/tmp' || norm === '/private/tmp' || norm === '/var/tmp' || /\/AppData\/Local\/Temp$/i.test(norm)) {
    return 'Temp / Scratch';
  }
  const homeNorm = os.homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm === homeNorm || (process.platform === 'win32' && norm.toLowerCase() === homeNorm.toLowerCase())) {
    return 'Home';
  }
  if (/^[a-zA-Z]:$/.test(norm)) return norm.toUpperCase();
  const base = path.posix.basename(norm);
  return base || 'Codex Quick Chat';
}

function normalizeServiceTier(tier) {
  if (!tier) return null;
  const t = String(tier).toLowerCase();
  if (t === 'priority' || t === 'fast') return 'priority';
  if (t === 'ultrafast') return 'ultrafast';
  if (t === 'flex') return 'flex';
  if (t === 'standard' || t === 'default') return 'standard';
  return null;
}

export async function parseSingleCodexFile(fullPath, st, device, titleMap, { rawOnly = false, deviceId = null } = {}) {
  const keyId = deviceId || device;
  const isZst = fullPath.endsWith('.zst');
  const fileStream = fs.createReadStream(fullPath);
  const decompressor = isZst ? zlib.createZstdDecompress() : null;
  const input = decompressor ? fileStream.pipe(decompressor) : fileStream;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  let streamErr = null;
  const onStreamErr = (err) => {
    if (!streamErr) streamErr = err;
    rl.close();
  };
  fileStream.on('error', (err) => {
    if (decompressor && !decompressor.destroyed) decompressor.destroy(err);
    onStreamErr(err);
  });
  if (decompressor) {
    decompressor.on('error', onStreamErr);
  }

  let sessionId = path.basename(fullPath).replace(/\.jsonl(\.zst)?$/, '');
  let cwd = '';
  let currentModel = 'unknown';
  let serviceTier = 'standard';
  let firstUserPrompt = '';
  let forkedCutoffMs = 0;
  let prevTotalKey = '';
  let prevTotal = null;
  let latestRateLimits = null;
  let callSeq = 0;
  const calls = [];

  try {
    for await (const line of rl) {
      if (streamErr) break;
      if (!line) continue;
      // Fast substring pre-filter avoids JSON.parse on giant image/tool output lines!
      const interesting =
        line.includes('token_count') ||
        line.includes('session_meta') ||
        line.includes('turn_context') ||
        line.includes('service_tier') ||
        line.includes('thread_settings') ||
        (!firstUserPrompt && (line.includes('user_message') || line.includes('input_text')));
      if (!interesting) continue;

      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }

      const pl = ev.payload;
      if (pl?.thread_settings?.service_tier) {
        const nt = normalizeServiceTier(pl.thread_settings.service_tier);
        if (nt) serviceTier = nt;
      }
      if (pl?.service_tier) {
        const nt = normalizeServiceTier(pl.service_tier);
        if (nt) serviceTier = nt;
      }

      if (ev.type === 'session_meta' && pl) {
        if (pl.id || pl.session_id) sessionId = pl.id || pl.session_id;
        if (pl.cwd) cwd = pl.cwd;
        if (pl.model) currentModel = pl.model;
        if (pl.forked_from_id && pl.timestamp) {
          const ms = Date.parse(pl.timestamp);
          if (Number.isFinite(ms) && ms > 0) forkedCutoffMs = ms;
        }
        continue;
      }

      if (ev.type === 'turn_context' && pl) {
        if (pl.cwd) cwd = pl.cwd;
        if (pl.model) currentModel = pl.model;
        continue;
      }

      if (!firstUserPrompt && ev.type === 'event_msg' && pl?.type === 'user_message' && pl.message) {
        firstUserPrompt = cleanTitle(pl.message);
        continue;
      }

      if (!firstUserPrompt && ev.type === 'response_item' && pl?.role === 'user' && Array.isArray(pl.content)) {
        const textBlock = pl.content.find(
          (b) => b.type === 'input_text' && b.text && !b.text.startsWith('<environment_context>') && !b.text.startsWith('# AGENTS.md')
        );
        if (textBlock) firstUserPrompt = cleanTitle(textBlock.text);
      }

      if (ev.type === 'event_msg' && pl?.type === 'token_count') {
        const tsMsRaw = ev.timestamp ? Date.parse(ev.timestamp) : Math.round(st.mtimeMs);
        const safeTsForQuota = Number.isFinite(tsMsRaw) && tsMsRaw > 0 ? tsMsRaw : Math.round(st.mtimeMs);
        if (pl.rate_limits && (pl.rate_limits.primary || pl.rate_limits.secondary || pl.rate_limits.credits)) {
          if (!latestRateLimits || safeTsForQuota >= latestRateLimits.tsMs) {
            latestRateLimits = { rateLimits: pl.rate_limits, tsMs: safeTsForQuota, device };
          }
        }
        if (!pl.info) continue;
        const info = pl.info;
        const tot = info.total_token_usage;
        const last = info.last_token_usage;
        if (!tot && !last) continue;

        const tsMs = tsMsRaw;
        const safeTs = safeTsForQuota;

        const curTot = tot
          ? {
              in: Math.max(0, Number(tot.input_tokens) || 0),
              cached: Math.max(0, Number(tot.cached_input_tokens) || 0),
              cw: Math.max(0, Number(tot.cache_write_input_tokens) || 0),
              out: Math.max(0, Number(tot.output_tokens) || 0),
              reas: Math.max(0, Number(tot.reasoning_output_tokens) || 0),
            }
          : null;

        // Deduplicate identical consecutive total_token_usage pings (Codex rate-limit updates)
        if (curTot) {
          const totKey = `${curTot.in}:${curTot.cached}:${curTot.cw}:${curTot.out}:${curTot.reas}`;
          if (totKey === prevTotalKey) continue;
          prevTotalKey = totKey;
        }

        let dInput = 0, dCached = 0, dCacheWrite = 0, dOutput = 0, dReasoning = 0;
        if (last) {
          // Prefer per-call `last_token_usage`, AND keep cumulative baseline synced for mixed-event streams!
          dInput = Math.max(0, Number(last.input_tokens) || 0);
          dCached = Math.max(0, Number(last.cached_input_tokens) || 0);
          dCacheWrite = Math.max(0, Number(last.cache_write_input_tokens) || 0);
          dOutput = Math.max(0, Number(last.output_tokens) || 0);
          dReasoning = Math.max(0, Number(last.reasoning_output_tokens) || 0);
          if (curTot) {
            prevTotal = curTot;
          } else if (prevTotal) {
            // Advance cumulative baseline when a standalone last_token_usage arrives without total_token_usage
            prevTotal = {
              in: prevTotal.in + dInput,
              cached: prevTotal.cached + dCached,
              cw: prevTotal.cw + dCacheWrite,
              out: prevTotal.out + dOutput,
              reas: prevTotal.reas + dReasoning,
            };
          } else {
            // Initialize cumulative baseline on first standalone last_token_usage so subsequent total-only events don't double-count!
            prevTotal = {
              in: dInput,
              cached: dCached,
              cw: dCacheWrite,
              out: dOutput,
              reas: dReasoning,
            };
          }
        } else if (curTot) {
          if (prevTotal && curTot.in >= prevTotal.in && curTot.out >= prevTotal.out) {
            dInput = curTot.in - prevTotal.in;
            dCached = Math.max(0, curTot.cached - prevTotal.cached);
            dCacheWrite = Math.max(0, curTot.cw - prevTotal.cw);
            dOutput = curTot.out - prevTotal.out;
            dReasoning = Math.max(0, curTot.reas - prevTotal.reas);
          } else {
            // Either first cumulative event OR genuine cumulative counter reset
            dInput = curTot.in;
            dCached = curTot.cached;
            dCacheWrite = curTot.cw;
            dOutput = curTot.out;
            dReasoning = curTot.reas;
          }
          prevTotal = curTot;
        }

        // Skip replayed parent events before a fork's creation timestamp (after updating cumulative baseline!)
        if (forkedCutoffMs > 0 && safeTs < forkedCutoffMs) {
          continue;
        }

        if (dInput === 0 && dOutput === 0 && dCached === 0 && dCacheWrite === 0) continue;

        const cacheRead = Math.min(dCached, dInput);
        const inputUncached = Math.max(0, dInput - cacheRead);
        const reasoning = Math.min(dReasoning, dOutput);
        const outputVisible = Math.max(0, dOutput - reasoning);

        const rawModel = info.model || currentModel || 'unknown';
        const project = extractProjectFromCwd(cwd);
        const title = titleMap.get(sessionId) || firstUserPrompt || `${sessionId.slice(0, 8)} (${project})`;

        callSeq++;
        const baseCall = {
          id: `codex:${keyId}:${sessionId}:${ev.ordinal ?? callSeq}`,
          device,
          device_id: keyId,
          tool: 'codex',
          raw_model: rawModel,
          service_tier: serviceTier,
          project,
          session_id: `${keyId}:codex:${sessionId}`,
          session_title: title,
          ts_ms: safeTs,
          input_uncached: inputUncached,
          cache_read: cacheRead,
          cache_write: dCacheWrite,
          output_visible: outputVisible,
          reasoning,
        };

        if (rawOnly) {
          calls.push(baseCall);
        } else {
          const model = normalizeModelName(rawModel);
          const priced = calculateCallCost({
            model,
            inputUncached,
            cacheRead,
            cacheWrite: dCacheWrite,
            outputVisible,
            reasoning,
            serviceTier,
          });
          calls.push({
            ...baseCall,
            model,
            vendor: inferVendor(model),
            date_local: localDateStr(safeTs),
            hour_local: localHourStr(safeTs),
            cost_usd: priced.costUsd,
            cache_saved_usd: priced.cacheSavedUsd,
            unpriced: priced.unpriced,
            pricing_date: priced.pricingDate,
            rate_summary: priced.rateSummary,
          });
        }
      }
    }
  } catch (err) {
    if (!streamErr) streamErr = err;
  } finally {
    rl.close();
    if (decompressor && !decompressor.destroyed) decompressor.destroy();
    fileStream.destroy();
  }

  if (streamErr) {
    return { ok: false, calls: [], latestRateLimits: null, error: streamErr.message || String(streamErr) };
  }
  return { ok: true, calls, latestRateLimits };
}

function resolveCodexDir(homeDir = os.homedir()) {
  if (process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME)) {
    return path.resolve(process.env.CODEX_HOME);
  }
  return path.join(homeDir, '.codex');
}

/** Fast tail-only (<2ms) scan of the 6 most recent local Codex .jsonl files for live rate_limits */
export function scanLatestCodexRateLimits({ device = '', homeDir = os.homedir() } = {}) {
  const sessionsDir = path.join(resolveCodexDir(homeDir), 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;
  const all = walkCodexFiles(sessionsDir).filter((f) => f.endsWith('.jsonl'));
  const recent = all
    .map((f) => {
      try {
        return { f, mtimeMs: fs.statSync(f).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 6);

  let best = null;
  let lastKnownPlanType = null;
  let lastKnownPlanTs = 0;
  for (const item of recent) {
    try {
      const st = fs.statSync(item.f);
      const readSize = Math.min(st.size, 256 * 1024);
      const fd = fs.openSync(item.f, 'r');
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n');
      let foundInFile = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line || !line.includes('rate_limits') || !line.includes('token_count')) continue;
        try {
          const ev = JSON.parse(line);
          const rl = ev?.payload?.rate_limits;
          if (!rl || (!rl.primary && !rl.secondary && !rl.credits)) continue;
          const tsMs = ev.timestamp ? Date.parse(ev.timestamp) : Math.round(st.mtimeMs);
          const safeTs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : Math.round(st.mtimeMs);
          if (rl.plan_type && safeTs >= lastKnownPlanTs) {
            lastKnownPlanType = rl.plan_type;
            lastKnownPlanTs = safeTs;
          }
          if (!foundInFile) {
            foundInFile = true;
            if (!best || safeTs > best.tsMs) {
              best = { rateLimits: { ...rl }, tsMs: safeTs, device };
            }
          }
          if (foundInFile && lastKnownPlanType) break;
        } catch {}
      }
    } catch {}
  }
  if (best && !best.rateLimits.plan_type && lastKnownPlanType) {
    best.rateLimits.plan_type = lastKnownPlanType;
  }
  return best;
}

export async function parseLocalCodex({ device, deviceId = null, syncStateMap, forceFull = false, homeDir = os.homedir(), rawOnly = false }) {
  const keyId = deviceId || device;
  const codexDir = resolveCodexDir(homeDir);
  if (!fs.existsSync(codexDir)) {
    return { calls: [], syncedFiles: [], enumeratedKeys: [], enumerationOk: true, sessionTitles: [], failedFiles: [] };
  }

  const titleMap = loadSessionIndexTitles(codexDir);
  const datedFiles = walkCodexFiles(path.join(codexDir, 'sessions'));
  const archivedFiles = walkCodexFiles(path.join(codexDir, 'archived_sessions'));

  // Deduplicate by stem (active sessions win over archived copy)
  const seenBase = new Set();
  const files = [];
  for (const f of [...datedFiles, ...archivedFiles]) {
    const stem = path.basename(f).replace(/\.zst$/, '');
    if (seenBase.has(stem)) continue;
    seenBase.add(stem);
    files.push(f);
  }

  const calls = [];
  const syncedFiles = [];
  const enumeratedKeys = [];
  const failedFiles = [];
  let latestRateLimits = null;

  for (const fullPath of files) {
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      continue;
    }

    const fileKey = `${keyId}:codex:${fullPath}`;
    enumeratedKeys.push(fileKey);
    const prev = syncStateMap.get(fileKey);
    if (!forceFull && prev && Math.abs(prev.mtime_ms - st.mtimeMs) < 1 && prev.size === st.size) {
      continue;
    }

    const res = await parseSingleCodexFile(fullPath, st, device, titleMap, { rawOnly, deviceId: keyId });
    if (!res.ok) {
      failedFiles.push({ file_key: fileKey, error: res.error });
      continue;
    }
    calls.push(...res.calls);
    if (res.latestRateLimits && (!latestRateLimits || res.latestRateLimits.tsMs > latestRateLimits.tsMs)) {
      latestRateLimits = res.latestRateLimits;
    }
    syncedFiles.push({ file_key: fileKey, device: keyId, tool: 'codex', mtime_ms: st.mtimeMs, size: st.size });
  }

  const sessionTitles = [];
  for (const [sid, title] of titleMap.entries()) {
    if (title) sessionTitles.push([`${keyId}:codex:${sid}`, cleanTitle(title)]);
  }

  return { calls, syncedFiles, enumeratedKeys, enumerationOk: true, sessionTitles, failedFiles, latestRateLimits };
}
