import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { normalizeModelName, inferVendor, calculateCallCost } from '../pricing.mjs';
import { localDateStr, localHourStr } from '../db.mjs';

const SESSION_LOG_RE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/;

function walkDshLogs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkDshLogs(p, out);
    else if (e.isFile() && SESSION_LOG_RE.test(e.name)) out.push(p);
  }
  return out;
}

function decodeZstdStream(buf) {
  if (!buf || buf.length === 0) return '';
  // Node 24's built-in libzstd natively decompresses single & multi-frame zstd streams
  // without splitting JSON lines across frame boundaries.
  return zlib.zstdDecompressSync(buf).toString('utf8');
}

function cleanTitle(raw) {
  if (!raw) return '';
  let s = String(raw).replace(/\s+/g, ' ').trim();
  if (s.length > 72) s = s.slice(0, 72).trimEnd() + '…';
  return s;
}

export function parseLocalDsh({ device, deviceId = null, syncStateMap, forceFull = false, homeDir = os.homedir(), rawOnly = false }) {
  const keyId = deviceId || device;
  const dshDir = path.join(homeDir, '.dsh', 'sessions');
  if (!fs.existsSync(dshDir)) return { calls: [], syncedFiles: [], enumeratedKeys: [], enumerationOk: true };

  const files = walkDshLogs(dshDir);
  const calls = [];
  const syncedFiles = [];
  const enumeratedKeys = [];

  for (const fullPath of files) {
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      continue;
    }

    const fileKey = `${keyId}:dsh:${fullPath}`;
    enumeratedKeys.push(fileKey);
    const prev = syncStateMap.get(fileKey);
    if (!forceFull && prev && Math.abs(prev.mtime_ms - st.mtimeMs) < 1 && prev.size === st.size) {
      continue;
    }

    let text = '';
    try {
      const buf = fs.readFileSync(fullPath);
      text = fullPath.endsWith('.zstd') ? decodeZstdStream(buf) : buf.toString('utf8');
    } catch {
      // Never advance sync_files checkpoint when decompression/read fails!
      continue;
    }

    const lines = text.split('\n');
    let sessionId = path.basename(path.dirname(fullPath));
    let project = 'dsh';
    let currentModel = 'deepseek-flash';
    let firstUserPrompt = '';
    let callSeq = 0;

    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }

      if (ev.type === 'session') {
        if (ev.id) sessionId = ev.id;
        if (ev.cwd) {
          const base = path.posix.basename(String(ev.cwd).replace(/\\/g, '/').replace(/\/+$/, ''));
          if (base && !/^[a-zA-Z]:$/.test(base)) project = base;
        }
        continue;
      }

      if (ev.type === 'request/header' && ev.data?.header?.config?.model) {
        currentModel = ev.data.header.config.model;
        continue;
      }

      if (!firstUserPrompt && ev.type === 'user/message' && ev.data?.source?.kind !== 'time-context') {
        const content = ev.data?.content;
        if (Array.isArray(content)) {
          const tb = content.find((c) => c.type === 'text' && c.text);
          if (tb) firstUserPrompt = cleanTitle(tb.text);
        } else if (typeof content === 'string') {
          firstUserPrompt = cleanTitle(content);
        }
        continue;
      }

      if (ev.type === 'assistant/message' && ev.data?.usage) {
        const u = ev.data.usage;
        const inputUncached = Math.max(0, Number(u.inputTokens) || 0);
        const outputTotal = Math.max(0, Number(u.outputTokens) || 0);
        const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
        const cacheWrite = Math.max(0, Number(u.cacheWriteTokens) || 0);
        const reasoning = Math.min(Math.max(0, Number(u.reasoningTokens) || 0), outputTotal);
        const outputVisible = Math.max(0, outputTotal - reasoning);

        if (inputUncached === 0 && outputTotal === 0 && cacheRead === 0 && cacheWrite === 0) continue;

        callSeq++;
        const tsMs = typeof ev.time === 'number' && ev.time > 1e12 ? ev.time : Math.round(st.mtimeMs);
        const rawModel = ev.data.model || currentModel || 'deepseek-flash';
        const title = firstUserPrompt || `${sessionId.slice(0, 12)} (${project})`;
        const turnKey =
          ev.seq !== undefined && ev.seq !== null
            ? ev.seq
            : ev.data.turn !== undefined && ev.data.step !== undefined
              ? `${ev.data.turn}_${ev.data.step}`
              : `seq_${callSeq}`;

        const baseCall = {
          id: `dsh:${keyId}:${sessionId}:${turnKey}`,
          device,
          device_id: keyId,
          tool: 'dsh',
          raw_model: rawModel,
          service_tier: 'standard',
          project,
          session_id: `${keyId}:dsh:${sessionId}`,
          session_title: title,
          ts_ms: tsMs,
          input_uncached: inputUncached,
          cache_read: cacheRead,
          cache_write: cacheWrite,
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
            cacheWrite,
            outputVisible,
            reasoning,
          });
          calls.push({
            ...baseCall,
            model,
            vendor: inferVendor(model),
            date_local: localDateStr(tsMs),
            hour_local: localHourStr(tsMs),
            cost_usd: priced.costUsd,
            cache_saved_usd: priced.cacheSavedUsd,
            unpriced: priced.unpriced,
            pricing_date: priced.pricingDate,
            rate_summary: priced.rateSummary,
          });
        }
      }
    }

    syncedFiles.push({ file_key: fileKey, device: keyId, tool: 'dsh', mtime_ms: st.mtimeMs, size: st.size });
  }

  return { calls, syncedFiles, enumeratedKeys, enumerationOk: true };
}
