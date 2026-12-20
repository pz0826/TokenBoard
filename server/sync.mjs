import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DATA_DIR,
  getDb,
  getSyncStateMap,
  commitDeviceSync,
  migrateDeviceToImmutableId,
  upsertDeviceRecord,
  setMeta,
  getMeta,
  localDateStr,
  localHourStr,
} from './db.mjs';
import { detectOsLabel, loadConfig } from './config.mjs';
import { syncWithHub } from './hub-client.mjs';
import { refreshQuotaSnapshot } from './quota.mjs';
import { backfillUnpricedCalls, ensurePricingLoaded, normalizeModelName, inferVendor, calculateCallCost } from './pricing.mjs';
import { parseLocalAntigravity } from './parsers/antigravity.mjs';
import { parseLocalCodex } from './parsers/codex.mjs';
import { parseLocalDsh } from './parsers/dsh.mjs';
import { materializeMenubarSnapshot } from './menubar.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REMOTE_SCRIPT_PATH = path.join(__dirname, 'remote_collect.py');
const SYNC_LOCK_PATH = path.join(DATA_DIR, '.sync.lock');
const DEFAULT_COLLECTOR_TIMEOUT_MS = Number(process.env.TOKEN_BOARD_SSH_TIMEOUT_MS || 45_000);

let syncInFlight = null;
let inFlightOpts = { forceFull: false, refreshPricing: false };
let pendingSyncOpts = null;
let pendingPromise = null;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function acquireCrossProcessLock(timeoutMs = 15_000) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(SYNC_LOCK_PATH, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      fs.closeSync(fd);
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(SYNC_LOCK_PATH, 'utf8'));
          if (cur?.pid === process.pid) fs.unlinkSync(SYNC_LOCK_PATH);
        } catch {}
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return () => {};
      // Check if existing lock owner is stale/dead or older than 2 minutes
      let stale = false;
      try {
        const raw = fs.readFileSync(SYNC_LOCK_PATH, 'utf8');
        const info = JSON.parse(raw);
        if (!isPidAlive(info?.pid) || Date.now() - Number(info?.startedAt || 0) > 120_000) {
          stale = true;
        }
      } catch {
        try {
          const st = fs.statSync(SYNC_LOCK_PATH);
          if (Date.now() - st.mtimeMs > 120_000) stale = true;
        } catch {
          stale = true;
        }
      }
      if (stale) {
        try {
          fs.unlinkSync(SYNC_LOCK_PATH);
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

export function runRemoteCollector(
  sshHost,
  deviceName,
  stateMap,
  forceFull,
  { timeoutMs = DEFAULT_COLLECTOR_TIMEOUT_MS, spawnCmd = 'ssh', spawnArgsOverride = null } = {}
) {
  return new Promise((resolve, reject) => {
    const script = fs.readFileSync(REMOTE_SCRIPT_PATH, 'utf8');
    const compactState = {};
    for (const [k, v] of stateMap.entries()) compactState[k] = [v.mtime_ms, v.size];

    const payload = JSON.stringify({
      code: script,
      device: deviceName,
      forceFull: Boolean(forceFull),
      state: compactState,
    });

    const remoteCmd =
      "python3 -c 'import sys,json; p=json.loads(sys.stdin.read()); exec(compile(p[\"code\"],\"remote_collect.py\",\"exec\"),{\"__name__\":\"__main__\",\"__tb_cfg__\":p})'";
    const args = spawnArgsOverride || [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=10',
      '-o', 'ServerAliveCountMax=3',
      sshHost,
      remoteCmd,
    ];

    const child = spawn(spawnCmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let killTimer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (killTimer) clearTimeout(killTimer);
      if (err) reject(err);
      else resolve(val);
    };

    const deadlineTimer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
        } catch {}
      }, 2000);
      killTimer.unref();
      finish(new Error(`SSH collector for ${sshHost} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    deadlineTimer.unref();

    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.stdin.on('error', () => {
      // Ignore EPIPE when remote ssh closes stdin early (auth failure, unreachable host, etc.)
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        finish(new Error(`SSH ${sshHost} exited ${code ?? signal}: ${stderr}`));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(outChunks).toString('utf8'));
        finish(null, parsed);
      } catch (e) {
        finish(new Error(`Failed to parse remote JSON from ${sshHost}: ${e.message}`));
      }
    });

    try {
      child.stdin.write(payload);
      child.stdin.end();
    } catch (err) {
      finish(err);
    }
  });
}

function hydrateCalls(rawCalls) {
  return rawCalls.map((c) => {
    const model = normalizeModelName(c.raw_model);
    const priced = calculateCallCost({
      model,
      inputUncached: c.input_uncached,
      cacheRead: c.cache_read,
      cacheWrite: c.cache_write,
      outputVisible: c.output_visible,
      reasoning: c.reasoning,
      serviceTier: c.service_tier || 'standard',
    });
    return {
      ...c,
      model,
      vendor: inferVendor(model),
      date_local: localDateStr(c.ts_ms),
      hour_local: localHourStr(c.ts_ms),
      cost_usd: priced.costUsd,
      cache_saved_usd: priced.cacheSavedUsd,
      unpriced: priced.unpriced,
      pricing_date: priced.pricingDate,
      rate_summary: priced.rateSummary,
    };
  });
}

async function executeSyncPass({
  forceFull = false,
  refreshPricing = false,
  remoteCollector = runRemoteCollector,
  skipLocal = false,
  skipRemote = false,
  skipHub = false,
  skipQuota = false,
  sshRemotesOverride = null,
  onAfterSync = null,
  dbOverride = null,
} = {}) {
  const releaseLock = dbOverride ? () => {} : await acquireCrossProcessLock();
  if (!releaseLock) {
    return {
      skipped: true,
      reason: 'Another TokenBoard sync process is currently active',
      startedAt: Date.now(),
      finishedAt: Date.now(),
      durationMs: 0,
      devices: {},
    };
  }

  try {
    const startedAt = Date.now();
    const db = dbOverride || getDb();
    const cfg = loadConfig();
    const localDevice = cfg.deviceName;
    const localDeviceId = cfg.deviceId;
    const sshRemotes = sshRemotesOverride !== null ? sshRemotesOverride : cfg.sshRemotes || [];

    let pricingEnsured = false;
    const ensurePricingOnce = async () => {
      if (pricingEnsured) return;
      await ensurePricingLoaded(refreshPricing);
      pricingEnsured = true;
    };

    if (refreshPricing) {
      await ensurePricingOnce();
    }

    const status = {
      startedAt,
      finishedAt: 0,
      durationMs: 0,
      totalChangedRows: 0,
      localDevice,
      localDeviceId,
      devices: {},
      hub: null,
    };

    let observedCodex = null;

    // 1. Local device sync (keyed by immutable deviceId, displayed with deviceName)
    if (!skipLocal) {
      try {
        // Safety migration gate: auto-migrate any legacy name-keyed local rows BEFORE local log scanning!
        if (localDevice && localDeviceId && localDevice !== localDeviceId) {
          const hasLegacy =
            db
              .prepare("SELECT 1 FROM calls WHERE device = ? AND (device_id = '' OR device_id = ?) LIMIT 1")
              .get(localDevice, localDevice) ||
            db.prepare('SELECT 1 FROM sync_files WHERE device = ? LIMIT 1').get(localDevice);
          if (hasLegacy) {
            migrateDeviceToImmutableId(db, localDevice, localDeviceId, {
              isLocal: true,
              osName: detectOsLabel(),
              source: 'local',
            });
          }
        }
        upsertDeviceRecord(db, {
          deviceId: localDeviceId,
          deviceName: localDevice,
          osName: detectOsLabel(),
          isLocal: true,
          source: 'local',
          shareTitles: cfg.hub.shareTitles,
          status: 'active',
        });
        const localState = getSyncStateMap(db, localDeviceId);
        const ag = parseLocalAntigravity({ device: localDevice, deviceId: localDeviceId, syncStateMap: localState, forceFull, rawOnly: true });
        const cx = await parseLocalCodex({ device: localDevice, deviceId: localDeviceId, syncStateMap: localState, forceFull, rawOnly: true });
        const dsh = parseLocalDsh({ device: localDevice, deviceId: localDeviceId, syncStateMap: localState, forceFull, rawOnly: true });
        if (cx.latestRateLimits) observedCodex = cx.latestRateLimits;

        const rawLocalCalls = [...ag.calls, ...cx.calls, ...dsh.calls];
        let hydratedLocal = [];
        if (rawLocalCalls.length > 0) {
          await ensurePricingOnce();
          hydratedLocal = hydrateCalls(rawLocalCalls);
        }

        const allLocalFiles = [...ag.syncedFiles, ...cx.syncedFiles, ...dsh.syncedFiles];
        const enumeratedByTool = {};
        if (ag.enumerationOk) enumeratedByTool.antigravity = ag.enumeratedKeys;
        if (cx.enumerationOk) enumeratedByTool.codex = cx.enumeratedKeys;
        if (dsh.enumerationOk) enumeratedByTool.dsh = dsh.enumeratedKeys;

        const commitRes = commitDeviceSync(db, {
          device: localDeviceId,
          calls: hydratedLocal,
          syncedFiles: allLocalFiles,
          enumeratedByTool,
          sessionTitlesByTool: {
            antigravity: ag.sessionTitles || [],
            codex: cx.sessionTitles || [],
          },
        });

        status.totalChangedRows += (commitRes.changed || 0) + (commitRes.renamedRows || 0);
        status.devices[localDevice] = {
          ok: true,
          source: 'local',
          newOrUpdatedCalls: commitRes.changed || 0,
          submittedCalls: hydratedLocal.length,
          scannedFiles: allLocalFiles.length,
          prunedFiles: commitRes.prunedFiles || 0,
          failedFiles: (cx.failedFiles || []).length,
        };
      } catch (err) {
        status.devices[localDevice] = { ok: false, source: 'local', error: err.message };
      }
    }

    // 2. Optional SSH pull remotes (only if configured in config.json)
    if (!skipRemote && sshRemotes.length > 0) {
      for (const remote of sshRemotes) {
        try {
          upsertDeviceRecord(db, {
            deviceId: remote.deviceName,
            deviceName: remote.deviceName,
            isLocal: false,
            source: 'ssh',
            status: 'active',
          });
          const remoteState = getSyncStateMap(db, remote.deviceName);
          const res = await remoteCollector(remote.sshHost, remote.deviceName, remoteState, forceFull);
          const rawRemoteCalls = res.calls || [];
          let hydrated = [];
          if (rawRemoteCalls.length > 0) {
            await ensurePricingOnce();
            hydrated = hydrateCalls(rawRemoteCalls);
          }

          const commitRes = commitDeviceSync(db, {
            device: remote.deviceName,
            calls: hydrated,
            syncedFiles: res.syncedFiles || [],
            enumeratedByTool: res.enumeratedByTool || {},
            sessionTitlesByTool: res.sessionTitlesByTool || {},
          });

          status.totalChangedRows += (commitRes.changed || 0) + (commitRes.renamedRows || 0);
          status.devices[remote.deviceName] = {
            ok: true,
            source: 'ssh',
            newOrUpdatedCalls: commitRes.changed || 0,
            submittedCalls: hydrated.length,
            scannedFiles: (res.syncedFiles || []).length,
            prunedFiles: commitRes.prunedFiles || 0,
          };
        } catch (err) {
          status.devices[remote.deviceName] = { ok: false, source: 'ssh', error: err.message };
        }
      }
    }

    // 2.5 Backfill any previously unpriced local calls if fresh pricing now covers them
    if (!skipLocal) {
      const hasUnpriced = db
        .prepare(
          cfg.hub.enabled
            ? "SELECT 1 FROM calls WHERE unpriced = 1 AND model != 'unknown' AND (device_id = ? OR device_id = '') LIMIT 1"
            : "SELECT 1 FROM calls WHERE unpriced = 1 AND model != 'unknown' LIMIT 1"
        )
        .get(...(cfg.hub.enabled ? [localDeviceId] : []));
      if (hasUnpriced) {
        await ensurePricingOnce();
        status.totalChangedRows += backfillUnpricedCalls(db, {
          deviceId: cfg.hub.enabled ? localDeviceId : '',
        });
      }
    }

    // 3. Family Tailscale Hub sync (v2: per-device token, immutable deviceId, ordered hub_events!)
    if (!skipHub && !dbOverride && cfg.hub.enabled && cfg.hub.url && cfg.hub.deviceToken) {
      try {
        const hubRes = await syncWithHub(db, cfg, { forceFull });
        status.hub = hubRes;
        status.totalChangedRows += hubRes.pulledChanged || 0;
        for (const hd of hubRes.hubDevices || []) {
          const hdName = hd.deviceName || hd.device;
          if (!hdName || hd.deviceId === localDeviceId || status.devices[hdName]) continue;
          if (hd.status !== 'active' && (hd.calls || 0) === 0) continue;
          status.devices[hdName] = {
            ok: hd.status === 'active',
            status: hd.status || 'active',
            source: 'hub',
            os: hd.os || '',
            lastSeenAt: hd.lastSeenAt,
            shareTitles: hd.shareTitles,
            scannedFiles: 0,
          };
        }
      } catch (err) {
        status.hub = { ok: false, url: cfg.hub.url, error: err.message };
      }
    }

    // 4. Refresh local Plan Quota snapshot (Codex log rate_limits + official agy CLI)
    if (!skipQuota && !dbOverride) {
      try {
        await refreshQuotaSnapshot(db, cfg, { observedCodex });
      } catch {}
    }

    status.finishedAt = Date.now();
    status.durationMs = status.finishedAt - startedAt;
    setMeta(db, 'last_sync', status);
    try {
      materializeMenubarSnapshot(db);
    } catch {}
    if (typeof onAfterSync === 'function') {
      try {
        await onAfterSync(db, status);
      } catch {}
    }
    return status;
  } finally {
    releaseLock();
  }
}

export async function runSync(opts = {}) {
  const forceFull = Boolean(opts.forceFull);
  const refreshPricing = Boolean(opts.refreshPricing);

  if (syncInFlight) {
    // Preserve stronger flags (forceFull / refreshPricing) instead of silently dropping them!
    const needsFollowUp =
      (forceFull && !inFlightOpts.forceFull) ||
      (refreshPricing && !inFlightOpts.refreshPricing);
    if (!needsFollowUp) {
      return syncInFlight;
    }

    pendingSyncOpts = {
      ...opts,
      forceFull: Boolean(pendingSyncOpts?.forceFull || forceFull),
      refreshPricing: Boolean(pendingSyncOpts?.refreshPricing || refreshPricing),
    };
    if (!pendingPromise) {
      pendingPromise = syncInFlight
        .catch(() => {})
        .then(() => {
          const nextOpts = pendingSyncOpts;
          pendingSyncOpts = null;
          pendingPromise = null;
          if (!nextOpts) return getLastSyncStatus();
          return runSync(nextOpts);
        });
    }
    return pendingPromise;
  }

  inFlightOpts = { forceFull, refreshPricing };
  const currentRun = executeSyncPass(opts).finally(() => {
    if (syncInFlight === currentRun) {
      syncInFlight = null;
      inFlightOpts = { forceFull: false, refreshPricing: false };
    }
  });
  syncInFlight = currentRun;
  return currentRun;
}

export function getLastSyncStatus() {
  return getMeta(getDb(), 'last_sync', null);
}
