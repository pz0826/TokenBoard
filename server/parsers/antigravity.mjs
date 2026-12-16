import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseProtoFields, firstField, fieldText, fieldPositiveInt, protoTimestampMs } from './proto.mjs';
import { normalizeModelName, inferVendor, calculateCallCost } from '../pricing.mjs';
import { localDateStr, localHourStr } from '../db.mjs';

const PLACEHOLDER_MODELS = {
  MODEL_PLACEHOLDER_M16: 'gemini-3.1-pro-high',
  MODEL_PLACEHOLDER_M37: 'gemini-3.1-pro-high',
  MODEL_PLACEHOLDER_M36: 'gemini-3.1-pro-low',
  MODEL_PLACEHOLDER_M84: 'gemini-3.5-flash-high',
  MODEL_PLACEHOLDER_M18: 'gemini-3-flash',
  MODEL_PLACEHOLDER_M318: 'gemini-3.8-flash-high',
  MODEL_PLACEHOLDER_M319: 'gemini-3.8-flash-medium',
  MODEL_PLACEHOLDER_M320: 'gemini-3.8-flash-low',
  MODEL_PLACEHOLDER_M35: 'claude-sonnet-4-6',
  MODEL_PLACEHOLDER_M26: 'claude-opus-4-6-thinking',
};

const DISPLAY_TO_MODEL = [
  [/gemini\s*4\s*carbon/i, 'gemini-4-carbon'],
  [/gemini\s*4\s*neon/i, 'gemini-4-neon'],
  [/gemini\s*4\s*argon/i, 'gemini-4-argon'],
  [/gemini\s*4\s*hydrogen/i, 'gemini-4-hydrogen'],
  [/gemini\s*3\.8\s*flash/i, 'gemini-3.8-flash'],
  [/gemini\s*3\.1\s*pro/i, 'gemini-3.1-pro-preview'],
  [/gemini\s*3\s*flash/i, 'gemini-3-flash'],
  [/claude\s*sonnet\s*4\.6/i, 'claude-sonnet-4-6'],
  [/claude\s*opus\s*4\.6/i, 'claude-opus-4-6'],
];

function resolveModel(chatFields) {
  const attrs = new Map();
  for (const f of chatFields) {
    if (f.number !== 20 || !f.bytes) continue;
    const kv = parseProtoFields(f.bytes);
    const k = fieldText(firstField(kv, 1));
    const v = fieldText(firstField(kv, 2));
    if (k && v) attrs.set(k, v);
  }
  const displayName = fieldText(firstField(chatFields, 21));
  const modelEnum = attrs.get('model_enum') || '';
  const placeholder = PLACEHOLDER_MODELS[modelEnum];
  if (!displayName && placeholder) return { raw: placeholder, model: normalizeModelName(placeholder) };

  const rawField19 = fieldText(firstField(chatFields, 19));
  let raw = rawField19 || modelEnum || displayName || 'unknown';
  if (/^MODEL_PLACEHOLDER_/i.test(raw) && PLACEHOLDER_MODELS[raw]) {
    raw = PLACEHOLDER_MODELS[raw];
  } else if (raw === 'gemini-pro-default' && displayName) {
    for (const [re, mapped] of DISPLAY_TO_MODEL) {
      if (re.test(displayName)) {
        raw = mapped;
        break;
      }
    }
  }
  return { raw, model: normalizeModelName(raw) };
}

function extractCreatedAtMs(chatFields) {
  const metaField = firstField(chatFields, 9);
  if (!metaField?.bytes) return 0;
  const sub = parseProtoFields(metaField.bytes);
  return protoTimestampMs(firstField(sub, 4));
}

function extractStepIndex(db) {
  const stepByResp = new Map();
  const stepByGenIdx = new Map();
  let firstStepTs = 0;
  try {
    const rows = db.prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx').all();
    for (const r of rows) {
      if (!r.metadata) continue;
      const buf = typeof r.metadata === 'string' ? Buffer.from(r.metadata) : Buffer.from(r.metadata);
      const sf = parseProtoFields(buf);
      const tsMs =
        protoTimestampMs(firstField(sf, 7)) ||
        protoTimestampMs(firstField(sf, 8)) ||
        protoTimestampMs(firstField(sf, 1)) ||
        protoTimestampMs(firstField(sf, 6)) ||
        protoTimestampMs(firstField(sf, 32));
      if (!tsMs) continue;
      if (!firstStepTs || tsMs < firstStepTs) firstStepTs = tsMs;

      const f20 = firstField(sf, 20);
      let ownerCascadeId = '';
      let genIdx = null;
      if (f20?.bytes) {
        const m = parseProtoFields(f20.bytes);
        ownerCascadeId = fieldText(firstField(m, 4)) || '';
        const gidxField = firstField(m, 3);
        if (gidxField?.value !== undefined) genIdx = Number(gidxField.value);
      }

      const info = { tsMs, ownerCascadeId };
      const resp35 = fieldText(firstField(sf, 35));
      if (resp35 && !stepByResp.has(resp35)) stepByResp.set(resp35, info);

      const f9 = firstField(sf, 9);
      if (f9?.bytes) {
        const u = parseProtoFields(f9.bytes);
        const resp11 = fieldText(firstField(u, 11)) || fieldText(firstField(u, 7));
        if (resp11 && !stepByResp.has(resp11)) stepByResp.set(resp11, info);
        // Steps carrying usage (field 9) map directly to gen_metadata.idx (0 is omitted in proto3)
        stepByGenIdx.set(genIdx ?? 0, info);
      } else if (genIdx !== null && !stepByGenIdx.has(genIdx)) {
        stepByGenIdx.set(genIdx, info);
      }
    }
  } catch {}
  return { firstStepTs, stepByResp, stepByGenIdx };
}

function loadConversationSummaries(agRoot) {
  const map = new Map();
  const sumPath = path.join(agRoot, 'conversation_summaries.db');
  if (!fs.existsSync(sumPath)) return map;
  let db = null;
  try {
    db = new DatabaseSync(sumPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT conversation_id, title, parent_conversation_id, agent_name, workspace_uris, project_id FROM conversation_summaries'
      )
      .all();
    for (const r of rows) {
      if (!r.conversation_id) continue;
      map.set(r.conversation_id, {
        title: (r.title || '').trim(),
        parentId: (r.parent_conversation_id || '').trim(),
        agentName: (r.agent_name || '').trim(),
        workspaceUris: (r.workspace_uris || '').trim(),
        projectId: (r.project_id || '').trim(),
      });
    }
  } catch {
    // Ignore locked/missing summaries DB
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return map;
}

export function projectFromUriString(uriStr) {
  if (!uriStr) return '';
  const m = String(uriStr).match(/file:\/\/\/[^\x00-\x1F\x7F"',\s\]]+/i);
  if (!m) return '';
  let norm = '';
  try {
    const fsPath = fileURLToPath(m[0]);
    norm = fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    // Handle cross-OS file:///c%3A/Users/... URIs cleanly on POSIX too
    try {
      norm = decodeURIComponent(m[0].replace(/^file:\/\/\//i, '/'))
        .replace(/\\/g, '/')
        .replace(/\/+$/, '');
    } catch {
      return '';
    }
  }
  if (/\/\.gemini\/antigravity\/scratch(\/|$)/i.test(norm)) return 'Antigravity Quick Chat';
  const base = path.posix.basename(norm);
  if (base && base !== '/' && base !== '.' && !/^[a-zA-Z]:$/.test(base)) return base;
  return '';
}

function extractWorkspaceProject(db, fallbackProject) {
  try {
    const rows = db.prepare('SELECT data FROM trajectory_metadata_blob').all();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const text = rows.map((r) => decoder.decode(r.data)).join(' ');
    const found = projectFromUriString(text);
    if (found) return found;
  } catch {}
  return fallbackProject;
}

function cleanPromptTitle(raw) {
  if (!raw) return '';
  let s = String(raw)
    .replace(/\\n|\\r|\\t/g, ' ')
    .replace(/@\[[^\]]+\]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > 72) s = s.slice(0, 72).trimEnd() + '…';
  return s;
}

function extractTranscriptTitle(agRoot, cascadeId) {
  const transcriptPath = path.join(agRoot, 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return '';
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const m = chunk.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
    if (m && m[1]) return cleanPromptTitle(m[1]);
  } catch {}
  return '';
}

function reconcileOutput(totalField, thinking, response) {
  if (totalField?.value === undefined) return [response, thinking];
  const total = fieldPositiveInt(totalField);
  if (response + thinking === total) return [response, thinking];
  const keptThinking = Math.min(thinking, total);
  return [Math.max(0, total - keptThinking), keptThinking];
}

export function discoverAntigravityRoots(homeDir = os.homedir()) {
  const geminiDir = path.join(homeDir, '.gemini');
  const candidates = [
    { dir: path.join(geminiDir, 'antigravity'), fallbackProject: 'antigravity' },
    { dir: path.join(geminiDir, 'antigravity-cli'), fallbackProject: 'antigravity-cli' },
    { dir: path.join(geminiDir, 'antigravity-ide'), fallbackProject: 'antigravity-ide' },
  ];
  if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      candidates.push({ dir: path.join(process.env.APPDATA, 'Antigravity'), fallbackProject: 'antigravity' });
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push({ dir: path.join(process.env.LOCALAPPDATA, 'Antigravity'), fallbackProject: 'antigravity' });
    }
  }
  const seen = new Set();
  return candidates.filter((c) => {
    const resolved = path.resolve(c.dir);
    if (seen.has(resolved)) return false;
    seen.add(resolved);
    return fs.existsSync(path.join(c.dir, 'conversations'));
  });
}

export function parseLocalAntigravity({ device, deviceId = null, syncStateMap, forceFull = false, rawOnly = false, homeDir = os.homedir() }) {
  const keyId = deviceId || device;
  const roots = discoverAntigravityRoots(homeDir);
  const calls = [];
  const syncedFiles = [];
  const enumeratedKeys = [];
  const sessionTitles = [];
  let enumerationOk = true;

  for (const root of roots) {
    const convDir = path.join(root.dir, 'conversations');
    let entries;
    try {
      entries = fs.readdirSync(convDir);
    } catch {
      enumerationOk = false;
      continue;
    }

    const dbFiles = entries.filter((f) => f.endsWith('.db'));
    const existingCascadeIds = new Set(dbFiles.map((f) => f.replace(/\.db$/i, '')));
    const summaries = loadConversationSummaries(root.dir);
    for (const [cid, sum] of summaries.entries()) {
      if (sum?.title) {
        sessionTitles.push([`${keyId}:ag:${cid}`, cleanPromptTitle(sum.title)]);
      }
    }
    const titleCache = new Map();
    const getTitle = (cid, project) => {
      if (titleCache.has(cid)) return titleCache.get(cid);
      const sum = summaries.get(cid);
      let t = sum?.title ? cleanPromptTitle(sum.title) : '';
      if (!t && sum?.parentId) {
        const parentSum = summaries.get(sum.parentId);
        if (parentSum?.title) {
          const prefix = sum.agentName ? `[${sum.agentName}] ` : '';
          t = cleanPromptTitle(`${prefix}${parentSum.title}`);
        }
      }
      if (!t) t = extractTranscriptTitle(root.dir, cid);
      if (!t) t = `${cid.slice(0, 8)} (${project})`;
      titleCache.set(cid, t);
      return t;
    };
    const getProject = (cid, db) => {
      const sum = summaries.get(cid);
      const fromSummaryUri = projectFromUriString(sum?.workspaceUris);
      if (fromSummaryUri) return fromSummaryUri;
      const fromBlob = extractWorkspaceProject(db, '');
      if (fromBlob) return fromBlob;
      if (sum?.projectId && sum.projectId !== 'outside-of-project') return sum.projectId;
      return root.fallbackProject === 'antigravity' ? 'Antigravity Quick Chat' : root.fallbackProject;
    };

    for (const file of dbFiles) {
      const fullPath = path.join(convDir, file);
      let st;
      try {
        st = fs.statSync(fullPath);
        // Also check WAL mtime because SQLite writes go to -wal before checkpointing!
        const walPath = fullPath + '-wal';
        if (fs.existsSync(walPath)) {
          const wst = fs.statSync(walPath);
          st = { mtimeMs: Math.max(st.mtimeMs, wst.mtimeMs), size: st.size + wst.size };
        }
      } catch {
        continue;
      }

      const fileKey = `${keyId}:antigravity:${fullPath}`;
      enumeratedKeys.push(fileKey);
      const prev = syncStateMap.get(fileKey);
      if (!forceFull && prev && Math.abs(prev.mtime_ms - st.mtimeMs) < 1 && prev.size === st.size) {
        continue;
      }

      const cascadeId = file.replace(/\.db$/i, '');
      let db = null;
      try {
        db = new DatabaseSync(fullPath, { readOnly: true });
        const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();
        if (rows.length === 0) {
          syncedFiles.push({ file_key: fileKey, device: keyId, tool: 'antigravity', mtime_ms: st.mtimeMs, size: st.size });
          continue;
        }

        const project = getProject(cascadeId, db);
        const { firstStepTs, stepByResp, stepByGenIdx } = extractStepIndex(db);
        let lastKnownTs = firstStepTs || Math.round(st.mtimeMs);

        for (const row of rows) {
          if (!row.data) continue;
          const bytes = typeof row.data === 'string' ? Buffer.from(row.data) : Buffer.from(row.data);
          const rootFields = parseProtoFields(bytes);
          const chatBytes = firstField(rootFields, 1)?.bytes;
          if (!chatBytes) continue;
          const chatFields = parseProtoFields(chatBytes);
          const usageBytes = firstField(chatFields, 4)?.bytes;
          if (!usageBytes) continue;
          const usageFields = parseProtoFields(usageBytes);

          const inputUncached = fieldPositiveInt(firstField(usageFields, 2));
          const totalOutField = firstField(usageFields, 3);
          const totalOut = fieldPositiveInt(totalOutField);
          const cacheWrite = fieldPositiveInt(firstField(usageFields, 4));
          const cacheRead = fieldPositiveInt(firstField(usageFields, 5));
          const [outputVisible, reasoning] = reconcileOutput(
            totalOutField,
            fieldPositiveInt(firstField(usageFields, 9)),
            fieldPositiveInt(firstField(usageFields, 10))
          );

          if (inputUncached === 0 && cacheRead === 0 && cacheWrite === 0 && totalOut === 0 && outputVisible === 0 && reasoning === 0) continue;

          const rawRespId = fieldText(firstField(usageFields, 11)) || fieldText(firstField(usageFields, 7)) || '';
          const stepInfo = (rawRespId && stepByResp.get(rawRespId)) || stepByGenIdx.get(row.idx) || null;
          const ownerCascadeId = stepInfo?.ownerCascadeId || '';

          // Skip inherited parent-trajectory calls copied into compaction/fork DBs when parent DB exists
          if (ownerCascadeId && ownerCascadeId !== cascadeId && existingCascadeIds.has(ownerCascadeId)) {
            continue;
          }

          const { raw: rawModel, model } = resolveModel(chatFields);
          const exactTs = stepInfo?.tsMs || extractCreatedAtMs(chatFields);
          const tsMs = exactTs || lastKnownTs;
          if (exactTs) lastKnownTs = exactTs;

          const effectiveCascadeId = ownerCascadeId || cascadeId;
          const title = getTitle(effectiveCascadeId, project);
          const callId = rawRespId
            ? `antigravity:${keyId}:resp:${rawRespId}`
            : `antigravity:${keyId}:${effectiveCascadeId}:${row.idx}`;

          const baseCall = {
            id: callId,
            device,
            device_id: keyId,
            tool: 'antigravity',
            raw_model: rawModel,
            service_tier: 'standard',
            project,
            session_id: `${keyId}:ag:${effectiveCascadeId}`,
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

        syncedFiles.push({ file_key: fileKey, device: keyId, tool: 'antigravity', mtime_ms: st.mtimeMs, size: st.size });
      } catch {
        // Busy SQLite file will retry on next sync
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
  }

  return { calls, syncedFiles, enumeratedKeys, enumerationOk, sessionTitles };
}
