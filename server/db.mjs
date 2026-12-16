import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveDefaultDataDir() {
  if (process.env.TOKEN_BOARD_DATA_DIR) {
    return path.resolve(process.env.TOKEN_BOARD_DATA_DIR);
  }
  const portableDir = path.resolve(__dirname, '..', 'data');
  // Preserve repo-local data/ in developer checkouts if explicitly requested or already populated
  if (
    process.env.TOKEN_BOARD_PORTABLE === '1' ||
    fs.existsSync(path.join(portableDir, 'token-board.sqlite')) ||
    fs.existsSync(path.join(portableDir, 'config.json'))
  ) {
    return portableDir;
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TokenBoard');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'TokenBoard');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'token-board');
}

export const DATA_DIR = resolveDefaultDataDir();
export const DB_PATH = path.join(DATA_DIR, 'token-board.sqlite');

let dbInstance = null;

function initSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA journal_size_limit = 4194304;

    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      device TEXT NOT NULL,
      tool TEXT NOT NULL,
      model TEXT NOT NULL,
      raw_model TEXT NOT NULL,
      vendor TEXT NOT NULL,
      project TEXT NOT NULL,
      session_id TEXT NOT NULL,
      session_title TEXT NOT NULL,
      ts_ms INTEGER NOT NULL,
      date_local TEXT NOT NULL,
      hour_local TEXT NOT NULL,
      input_uncached INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      output_visible INTEGER NOT NULL,
      reasoning INTEGER NOT NULL,
      cost_usd REAL NOT NULL,
      cache_saved_usd REAL NOT NULL,
      unpriced INTEGER NOT NULL DEFAULT 0,
      pricing_date TEXT NOT NULL,
      rate_summary TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_calls_date ON calls(date_local);
    CREATE INDEX IF NOT EXISTS idx_calls_device_tool ON calls(device, tool, date_local);
    CREATE INDEX IF NOT EXISTS idx_calls_model ON calls(model, date_local);
    CREATE INDEX IF NOT EXISTS idx_calls_session ON calls(session_id);

    DROP INDEX IF EXISTS idx_calls_ts;
    DROP INDEX IF EXISTS idx_calls_project;

    CREATE TABLE IF NOT EXISTS sync_files (
      file_key TEXT PRIMARY KEY,
      device TEXT NOT NULL,
      tool TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      synced_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pricing_snapshots (
      effective_date TEXT PRIMARY KEY,
      fetched_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      models_count INTEGER NOT NULL,
      prices_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS devices (
      device_id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      os TEXT NOT NULL DEFAULT '',
      is_local INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'local',
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      share_titles INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active'
    );
  `);

  // Serialize idempotent ALTER TABLE migrations across concurrent Server + Sync Worker startup!
  db.exec('BEGIN IMMEDIATE;');
  try {
    const cols = db.prepare('PRAGMA table_info(calls)').all().map((c) => c.name);
    if (!cols.includes('sync_rev')) {
      db.exec('ALTER TABLE calls ADD COLUMN sync_rev INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.includes('device_id')) {
      db.exec("ALTER TABLE calls ADD COLUMN device_id TEXT NOT NULL DEFAULT '';");
    }
    const devCols = db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name);
    if (!devCols.includes('source')) {
      db.exec("ALTER TABLE devices ADD COLUMN source TEXT NOT NULL DEFAULT 'local';");
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_calls_device_rev ON calls(device, sync_rev);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_calls_device_id_rev ON calls(device_id, sync_rev);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_calls_device_id_rev_id ON calls(device_id, sync_rev, id);');
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  initSchema(db);
  return db;
}

export function getDb() {
  if (dbInstance) return dbInstance;
  dbInstance = openDatabase(DB_PATH);
  return dbInstance;
}

export function closeDb({ truncateWal = false } = {}) {
  if (!dbInstance) return;
  try {
    if (truncateWal) {
      dbInstance.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }
  } catch {}
  try {
    dbInstance.close();
  } catch {}
  dbInstance = null;
}

export function getDataRev(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('data_rev');
  const n = row ? Number(row.value) : 0;
  return Number.isFinite(n) ? n : 0;
}

export function bumpDataRev(db) {
  const next = getDataRev(db) + 1;
  setMeta(db, 'data_rev', String(next));
  return next;
}

export function localDateStr(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function localHourStr(tsMs) {
  const d = new Date(tsMs);
  return `${localDateStr(tsMs)} ${String(d.getHours()).padStart(2, '0')}:00`;
}

const UPSERT_CALL_SQL = `
  INSERT INTO calls (
    id, device, device_id, tool, model, raw_model, vendor, project, session_id, session_title,
    ts_ms, date_local, hour_local,
    input_uncached, cache_read, cache_write, output_visible, reasoning,
    cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary, sync_rev
  ) VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
    ?, ?, ?,
    ?, ?, ?, ?, ?,
    ?, ?, ?, ?, ?, ?
  )
  ON CONFLICT(id) DO UPDATE SET
    device = CASE WHEN excluded.device != '' THEN excluded.device ELSE calls.device END,
    device_id = CASE WHEN calls.device_id = '' AND excluded.device_id != '' THEN excluded.device_id ELSE calls.device_id END,
    model = CASE WHEN excluded.model != 'unknown' THEN excluded.model ELSE calls.model END,
    raw_model = CASE WHEN excluded.model != 'unknown' THEN excluded.raw_model ELSE calls.raw_model END,
    vendor = CASE WHEN excluded.model != 'unknown' THEN excluded.vendor ELSE calls.vendor END,
    project = CASE WHEN excluded.project != '' THEN excluded.project ELSE calls.project END,
    session_title = CASE WHEN excluded.session_title != '' THEN excluded.session_title ELSE calls.session_title END,
    ts_ms = CASE WHEN excluded.ts_ms > 0 THEN excluded.ts_ms ELSE calls.ts_ms END,
    date_local = CASE WHEN excluded.ts_ms > 0 THEN excluded.date_local ELSE calls.date_local END,
    hour_local = CASE WHEN excluded.ts_ms > 0 THEN excluded.hour_local ELSE calls.hour_local END,
    input_uncached = excluded.input_uncached,
    cache_read = excluded.cache_read,
    cache_write = excluded.cache_write,
    output_visible = excluded.output_visible,
    reasoning = excluded.reasoning,
    -- Atomic historical pricing lock: all 5 pricing columns update together ONLY when:
    -- (a) previously unpriced and now priced, (b) previously unknown model now resolved & priced,
    -- or (c) token counts actually changed (never silently zeroing an unchanged priced call).
    cost_usd = CASE
      WHEN (calls.unpriced = 1 AND excluded.unpriced = 0)
           OR (calls.model = 'unknown' AND excluded.model != 'unknown' AND excluded.unpriced = 0)
           OR calls.input_uncached != excluded.input_uncached
           OR calls.cache_read != excluded.cache_read
           OR calls.cache_write != excluded.cache_write
           OR calls.output_visible != excluded.output_visible
           OR calls.reasoning != excluded.reasoning
      THEN excluded.cost_usd
      ELSE calls.cost_usd
    END,
    cache_saved_usd = CASE
      WHEN (calls.unpriced = 1 AND excluded.unpriced = 0)
           OR (calls.model = 'unknown' AND excluded.model != 'unknown' AND excluded.unpriced = 0)
           OR calls.input_uncached != excluded.input_uncached
           OR calls.cache_read != excluded.cache_read
           OR calls.cache_write != excluded.cache_write
           OR calls.output_visible != excluded.output_visible
           OR calls.reasoning != excluded.reasoning
      THEN excluded.cache_saved_usd
      ELSE calls.cache_saved_usd
    END,
    unpriced = CASE
      WHEN (calls.unpriced = 1 AND excluded.unpriced = 0)
           OR (calls.model = 'unknown' AND excluded.model != 'unknown' AND excluded.unpriced = 0)
           OR calls.input_uncached != excluded.input_uncached
           OR calls.cache_read != excluded.cache_read
           OR calls.cache_write != excluded.cache_write
           OR calls.output_visible != excluded.output_visible
           OR calls.reasoning != excluded.reasoning
      THEN excluded.unpriced
      ELSE calls.unpriced
    END,
    pricing_date = CASE
      WHEN (calls.unpriced = 1 AND excluded.unpriced = 0)
           OR (calls.model = 'unknown' AND excluded.model != 'unknown' AND excluded.unpriced = 0)
           OR calls.input_uncached != excluded.input_uncached
           OR calls.cache_read != excluded.cache_read
           OR calls.cache_write != excluded.cache_write
           OR calls.output_visible != excluded.output_visible
           OR calls.reasoning != excluded.reasoning
      THEN excluded.pricing_date
      ELSE calls.pricing_date
    END,
    rate_summary = CASE
      WHEN (calls.unpriced = 1 AND excluded.unpriced = 0)
           OR (calls.model = 'unknown' AND excluded.model != 'unknown' AND excluded.unpriced = 0)
           OR calls.input_uncached != excluded.input_uncached
           OR calls.cache_read != excluded.cache_read
           OR calls.cache_write != excluded.cache_write
           OR calls.output_visible != excluded.output_visible
           OR calls.reasoning != excluded.reasoning
      THEN excluded.rate_summary
      ELSE calls.rate_summary
    END,
    sync_rev = excluded.sync_rev
  WHERE
    (calls.device_id = '' OR calls.device_id = excluded.device_id)
    AND (
      (excluded.device != '' AND calls.device != excluded.device)
      OR (calls.device_id = '' AND excluded.device_id != '')
      OR (excluded.model != 'unknown' AND (calls.model != excluded.model OR calls.raw_model != excluded.raw_model OR calls.vendor != excluded.vendor))
      OR (excluded.project != '' AND calls.project != excluded.project)
      OR (excluded.session_title != '' AND calls.session_title != excluded.session_title)
      OR (excluded.ts_ms > 0 AND (calls.ts_ms != excluded.ts_ms OR calls.date_local != excluded.date_local OR calls.hour_local != excluded.hour_local))
      OR calls.input_uncached != excluded.input_uncached
      OR calls.cache_read != excluded.cache_read
      OR calls.cache_write != excluded.cache_write
      OR calls.output_visible != excluded.output_visible
      OR calls.reasoning != excluded.reasoning
      OR (calls.unpriced = 1 AND excluded.unpriced = 0)
    )
`;

export function upsertCalls(db, rows, { inTransaction = false, syncRevOverride = null } = {}) {
  if (!rows || rows.length === 0) return { submitted: 0, changed: 0 };
  const stmt = db.prepare(UPSERT_CALL_SQL);
  const nextRev = syncRevOverride !== null ? syncRevOverride : getDataRev(db) + 1;
  let changed = 0;

  if (!inTransaction) db.exec('BEGIN');
  try {
    for (const r of rows) {
      const info = stmt.run(
        r.id, r.device, r.device_id || r.device, r.tool, r.model, r.raw_model, r.vendor, r.project,
        r.session_id, r.session_title, r.ts_ms, r.date_local, r.hour_local,
        r.input_uncached, r.cache_read, r.cache_write, r.output_visible, r.reasoning,
        r.cost_usd, r.cache_saved_usd, r.unpriced ? 1 : 0, r.pricing_date, r.rate_summary,
        nextRev
      );
      changed += Number(info?.changes || 0);
    }
    if (changed > 0) bumpDataRev(db);
    if (!inTransaction) db.exec('COMMIT');
  } catch (err) {
    if (!inTransaction) db.exec('ROLLBACK');
    throw err;
  }
  return { submitted: rows.length, changed };
}

export function upsertDeviceRecord(
  db,
  { deviceId, deviceName, osName = '', isLocal = false, source = '', lastSeenAt = Date.now(), shareTitles = true, status = 'active' }
) {
  if (!deviceId) return;
  const resolvedSource = source || (isLocal ? 'local' : 'hub');
  db.prepare(`
    INSERT INTO devices (device_id, device_name, os, is_local, source, last_seen_at, share_titles, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET
      device_name = CASE WHEN excluded.device_name != '' THEN excluded.device_name ELSE devices.device_name END,
      os = CASE WHEN excluded.os != '' THEN excluded.os ELSE devices.os END,
      is_local = CASE WHEN excluded.is_local = 1 THEN 1 ELSE devices.is_local END,
      source = CASE WHEN devices.is_local = 1 THEN 'local' WHEN excluded.source != '' THEN excluded.source ELSE devices.source END,
      last_seen_at = MAX(devices.last_seen_at, excluded.last_seen_at),
      share_titles = excluded.share_titles,
      status = excluded.status
  `).run(deviceId, deviceName || deviceId, osName, isLocal ? 1 : 0, resolvedSource, lastSeenAt, shareTitles ? 1 : 0, status);
}

/** Instant O(1)-key rename using immutable device_id (never touches calls.id, session_id, or sync_files!) */
export function renameDeviceById(db, deviceId, newName, { inTransaction = false } = {}) {
  if (!deviceId || !newName) return { callsUpdated: 0 };
  if (!inTransaction) db.exec('BEGIN');
  try {
    const cInfo = db
      .prepare('UPDATE calls SET device = ? WHERE device_id = ? AND device != ?')
      .run(newName, deviceId, newName);
    db.prepare('UPDATE devices SET device_name = ? WHERE device_id = ?').run(newName, deviceId);
    const callsUpdated = Number(cInfo?.changes || 0);
    if (callsUpdated > 0) bumpDataRev(db);
    if (!inTransaction) db.exec('COMMIT');
    return { callsUpdated };
  } catch (err) {
    if (!inTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

export function purgeDeviceData(db, deviceId, { inTransaction = false } = {}) {
  if (!deviceId) return { callsDeleted: 0 };
  if (!inTransaction) db.exec('BEGIN');
  try {
    const cInfo = db.prepare('DELETE FROM calls WHERE device_id = ?').run(deviceId);
    db.prepare('DELETE FROM devices WHERE device_id = ? AND is_local = 0').run(deviceId);
    const callsDeleted = Number(cInfo?.changes || 0);
    if (callsDeleted > 0) bumpDataRev(db);
    if (!inTransaction) db.exec('COMMIT');
    return { callsDeleted };
  } catch (err) {
    if (!inTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

export function purgeRemoteDevicesData(db, localDeviceId) {
  if (!localDeviceId) return { callsDeleted: 0 };
  db.exec('BEGIN');
  try {
    // Strictly delete ONLY confirmed remote Hub devices; never touch local device, SSH remotes, or unmigrated '' rows!
    const cInfo = db
      .prepare(
        `DELETE FROM calls
         WHERE device_id != ''
           AND device_id != ?
           AND device_id IN (SELECT device_id FROM devices WHERE is_local = 0 AND source = 'hub')`
      )
      .run(localDeviceId);
    db.prepare("DELETE FROM devices WHERE device_id != ? AND is_local = 0 AND source = 'hub'").run(localDeviceId);
    const callsDeleted = Number(cInfo?.changes || 0);
    if (callsDeleted > 0) bumpDataRev(db);
    db.exec('COMMIT');
    return { callsDeleted };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** One-time idempotent migration from legacy name-keyed rows to immutable deviceId keys (preserves locked prices!) */
export function migrateDeviceToImmutableId(db, legacyName, deviceId, { isLocal = false, osName = '', source = '' } = {}) {
  if (!legacyName || !deviceId || legacyName === deviceId) return { callsMigrated: 0, filesMigrated: 0 };
  db.exec('BEGIN');
  try {
    const callRows = db
      .prepare("SELECT id, tool, session_id, device, device_id, unpriced, pricing_date FROM calls WHERE device = ? AND (device_id = '' OR device_id = ?)")
      .all(legacyName, legacyName);

    const checkCall = db.prepare('SELECT id, unpriced, pricing_date FROM calls WHERE id = ?');
    const delCall = db.prepare('DELETE FROM calls WHERE id = ?');
    const updCall = db.prepare('UPDATE calls SET id = ?, device_id = ?, session_id = ? WHERE id = ?');

    let callsMigrated = 0;
    for (const r of callRows) {
      const idPrefix = `${r.tool}:${legacyName}:`;
      const newId = r.id.startsWith(idPrefix)
        ? `${r.tool}:${deviceId}:${r.id.slice(idPrefix.length)}`
        : r.id;
      const sidPrefix = `${legacyName}:`;
      const newSid = r.session_id.startsWith(sidPrefix)
        ? `${deviceId}:${r.session_id.slice(sidPrefix.length)}`
        : r.session_id;

      if (newId !== r.id) {
        const existing = checkCall.get(newId);
        if (existing) {
          const srcBetter =
            (r.unpriced === 0 && existing.unpriced === 1) ||
            (r.unpriced === existing.unpriced && r.pricing_date < existing.pricing_date);
          if (srcBetter) {
            delCall.run(newId);
            updCall.run(newId, deviceId, newSid, r.id);
          } else {
            delCall.run(r.id);
          }
          callsMigrated++;
          continue;
        }
      }
      updCall.run(newId, deviceId, newSid, r.id);
      callsMigrated++;
    }

    const fileRows = db.prepare('SELECT file_key FROM sync_files WHERE device = ?').all(legacyName);
    const checkFile = db.prepare('SELECT file_key FROM sync_files WHERE file_key = ?');
    const delFile = db.prepare('DELETE FROM sync_files WHERE file_key = ?');
    const updFile = db.prepare('UPDATE sync_files SET file_key = ?, device = ? WHERE file_key = ?');
    let filesMigrated = 0;
    const fPrefix = `${legacyName}:`;
    for (const f of fileRows) {
      const newKey = f.file_key.startsWith(fPrefix)
        ? `${deviceId}:${f.file_key.slice(fPrefix.length)}`
        : f.file_key;
      if (newKey !== f.file_key && checkFile.get(newKey)) {
        delFile.run(f.file_key);
      } else {
        updFile.run(newKey, deviceId, f.file_key);
      }
      filesMigrated++;
    }

    upsertDeviceRecord(db, { deviceId, deviceName: legacyName, osName, isLocal, source: source || (isLocal ? 'local' : 'hub') });
    if (callsMigrated > 0) bumpDataRev(db);
    db.exec('COMMIT');
    return { callsMigrated, filesMigrated };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function renameDeviceInDb(db, oldName, newName) {
  if (!oldName || !newName || oldName === newName) {
    return { callsUpdated: 0, callsMerged: 0, filesUpdated: 0 };
  }
  db.exec('BEGIN');
  try {
    const callRows = db
      .prepare('SELECT id, tool, session_id, unpriced, pricing_date FROM calls WHERE device = ?')
      .all(oldName);

    const checkCall = db.prepare('SELECT id, unpriced, pricing_date FROM calls WHERE id = ?');
    const delCall = db.prepare('DELETE FROM calls WHERE id = ?');
    const updCall = db.prepare('UPDATE calls SET id = ?, device = ?, session_id = ? WHERE id = ?');

    let callsUpdated = 0;
    let callsMerged = 0;
    for (const r of callRows) {
      const idPrefix = `${r.tool}:${oldName}:`;
      const newId = r.id.startsWith(idPrefix)
        ? `${r.tool}:${newName}:${r.id.slice(idPrefix.length)}`
        : r.id;
      const sidPrefix = `${oldName}:`;
      const newSid = r.session_id.startsWith(sidPrefix)
        ? `${newName}:${r.session_id.slice(sidPrefix.length)}`
        : r.session_id;

      if (newId !== r.id) {
        const existing = checkCall.get(newId);
        if (existing) {
          // Collision: preserve whichever row has locked/priced data (prefer unpriced=0 & older pricing_date)
          const srcBetter =
            (r.unpriced === 0 && existing.unpriced === 1) ||
            (r.unpriced === existing.unpriced && r.pricing_date < existing.pricing_date);
          if (srcBetter) {
            delCall.run(newId);
            updCall.run(newId, newName, newSid, r.id);
          } else {
            delCall.run(r.id);
          }
          callsMerged++;
          continue;
        }
      }
      updCall.run(newId, newName, newSid, r.id);
      callsUpdated++;
    }

    const fileRows = db
      .prepare('SELECT file_key, mtime_ms, size, synced_at FROM sync_files WHERE device = ?')
      .all(oldName);
    const checkFile = db.prepare('SELECT file_key FROM sync_files WHERE file_key = ?');
    const delFile = db.prepare('DELETE FROM sync_files WHERE file_key = ?');
    const updFile = db.prepare('UPDATE sync_files SET file_key = ?, device = ? WHERE file_key = ?');

    let filesUpdated = 0;
    const fPrefix = `${oldName}:`;
    for (const f of fileRows) {
      const newKey = f.file_key.startsWith(fPrefix)
        ? `${newName}:${f.file_key.slice(fPrefix.length)}`
        : f.file_key;
      if (newKey !== f.file_key && checkFile.get(newKey)) {
        delFile.run(f.file_key);
      } else {
        updFile.run(newKey, newName, f.file_key);
      }
      filesUpdated++;
    }

    if (callsUpdated > 0 || callsMerged > 0) bumpDataRev(db);
    db.exec('COMMIT');
    return { callsUpdated, callsMerged, filesUpdated };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getSyncStateMap(db, device) {
  const rows = db.prepare('SELECT file_key, mtime_ms, size FROM sync_files WHERE device = ?').all(device);
  const map = new Map();
  for (const r of rows) map.set(r.file_key, { mtime_ms: r.mtime_ms, size: r.size });
  return map;
}

export function markFilesSynced(db, entries, { inTransaction = false } = {}) {
  if (!entries || entries.length === 0) return;
  const stmt = db.prepare(`
    INSERT INTO sync_files (file_key, device, tool, mtime_ms, size, synced_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_key) DO UPDATE SET
      mtime_ms = excluded.mtime_ms,
      size = excluded.size,
      synced_at = excluded.synced_at
  `);
  const now = Date.now();
  if (!inTransaction) db.exec('BEGIN');
  try {
    for (const e of entries) {
      stmt.run(e.file_key, e.device, e.tool, e.mtime_ms, e.size, now);
    }
    if (!inTransaction) db.exec('COMMIT');
  } catch (err) {
    if (!inTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

export function pruneSyncFiles(db, device, tool, activeFileKeys, { inTransaction = false } = {}) {
  if (!Array.isArray(activeFileKeys)) return 0;
  const activeSet = new Set(activeFileKeys);
  const existing = db
    .prepare('SELECT file_key FROM sync_files WHERE device = ? AND tool = ?')
    .all(device, tool);
  const stale = existing.filter((r) => !activeSet.has(r.file_key)).map((r) => r.file_key);
  if (stale.length === 0) return 0;

  const delStmt = db.prepare('DELETE FROM sync_files WHERE file_key = ?');
  if (!inTransaction) db.exec('BEGIN');
  try {
    for (const key of stale) delStmt.run(key);
    if (!inTransaction) db.exec('COMMIT');
  } catch (err) {
    if (!inTransaction) db.exec('ROLLBACK');
    throw err;
  }
  return stale.length;
}

export function updateRenamedSessionTitles(db, device, tool, titleEntries, { inTransaction = false } = {}) {
  if (!titleEntries || titleEntries.length === 0) return 0;
  const currentRows = db
    .prepare('SELECT session_id, MAX(session_title) as title FROM calls WHERE (device_id = ? OR device = ?) AND tool = ? GROUP BY session_id')
    .all(device, device, tool);
  if (currentRows.length === 0) return 0;
  const curMap = new Map(currentRows.map((r) => [r.session_id, r.title]));

  const toUpdate = [];
  for (const [sessionId, newTitle] of titleEntries) {
    if (!newTitle) continue;
    const prev = curMap.get(sessionId);
    if (prev !== undefined && prev !== newTitle) {
      toUpdate.push([newTitle, sessionId]);
    }
  }
  if (toUpdate.length === 0) return 0;

  const nextRev = getDataRev(db) + 1;
  const stmt = db.prepare('UPDATE calls SET session_title = ?, sync_rev = ? WHERE session_id = ? AND session_title != ?');
  let changed = 0;
  if (!inTransaction) db.exec('BEGIN');
  try {
    for (const [title, sessionId] of toUpdate) {
      const info = stmt.run(title, nextRev, sessionId, title);
      changed += Number(info?.changes || 0);
    }
    if (changed > 0) bumpDataRev(db);
    if (!inTransaction) db.exec('COMMIT');
  } catch (err) {
    if (!inTransaction) db.exec('ROLLBACK');
    throw err;
  }
  return changed;
}

export function commitDeviceSync(db, { device, calls = [], syncedFiles = [], enumeratedByTool = {}, sessionTitlesByTool = {} }) {
  db.exec('BEGIN');
  try {
    const upsertRes = upsertCalls(db, calls, { inTransaction: true });
    markFilesSynced(db, syncedFiles, { inTransaction: true });
    let prunedFiles = 0;
    for (const [tool, keys] of Object.entries(enumeratedByTool)) {
      if (Array.isArray(keys)) {
        prunedFiles += pruneSyncFiles(db, device, tool, keys, { inTransaction: true });
      }
    }
    let renamedRows = 0;
    for (const [tool, entries] of Object.entries(sessionTitlesByTool)) {
      if (Array.isArray(entries) && entries.length > 0) {
        renamedRows += updateRenamedSessionTitles(db, device, tool, entries, { inTransaction: true });
      }
    }
    db.exec('COMMIT');
    return { ...upsertRes, prunedFiles, renamedRows };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function setMeta(db, key, value) {
  db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, typeof value === 'string' ? value : JSON.stringify(value));
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}
