import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './db.mjs';

export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

function defaultHostnameLabel() {
  const raw = (os.hostname() || 'My-Device').replace(/\.local$/i, '').trim();
  return raw || 'My-Device';
}

export function generateDeviceId() {
  return `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function detectOsLabel() {
  const p = process.platform;
  if (p === 'darwin') return 'macOS';
  if (p === 'win32') return 'Windows';
  if (p === 'linux') return 'Linux';
  return p;
}

export function defaultConfig() {
  return {
    deviceId: generateDeviceId(),
    deviceName: process.env.TOKEN_BOARD_LOCAL_NAME || defaultHostnameLabel(),
    hub: {
      enabled: false,
      url: '',
      hubId: '',
      hubName: '',
      deviceToken: '',
      // Default true: share full info (model, tokens, cost, project, session titles).
      // Toggle off in Settings to anonymize session titles pushed to Family Hub.
      shareTitles: true,
      status: 'disconnected', // 'connected' | 'revoked' | 'disconnected'
      revokedReason: '',
    },
    sshRemotes: [],
    quota: {
      enableCodex: true,
      enableAntigravityCli: true,
    },
  };
}

export function normalizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== 'object') return base;

  if (
    raw.deviceId !== undefined &&
    raw.deviceId !== null &&
    raw.deviceId !== '' &&
    (typeof raw.deviceId !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(raw.deviceId.trim()))
  ) {
    throw new Error(`Invalid deviceId in config.json: "${String(raw.deviceId)}"`);
  }
  const deviceId =
    typeof raw.deviceId === 'string' && raw.deviceId.trim()
      ? raw.deviceId.trim()
      : base.deviceId;

  const deviceName =
    typeof raw.deviceName === 'string' && raw.deviceName.trim()
      ? raw.deviceName.trim().slice(0, 64)
      : base.deviceName;

  const rawHub = raw.hub && typeof raw.hub === 'object' ? raw.hub : {};
  const hubUrl = typeof rawHub.url === 'string' ? rawHub.url.trim().replace(/\/+$/, '') : '';
  const hubId = typeof rawHub.hubId === 'string' ? rawHub.hubId.trim().slice(0, 64) : '';
  const hubName = typeof rawHub.hubName === 'string' ? rawHub.hubName.trim().slice(0, 80) : '';
  // Strictly accept v2 per-device token only; legacy v1 shared hub.token is retired and requires Invite Join.
  const deviceToken = typeof rawHub.deviceToken === 'string' ? rawHub.deviceToken.trim() : '';
  const hubEnabled = Boolean(rawHub.enabled && hubUrl && deviceToken);
  const shareTitles = rawHub.shareTitles === undefined ? true : Boolean(rawHub.shareTitles);
  const rawStatus = typeof rawHub.status === 'string' ? rawHub.status.trim() : '';
  const status =
    rawStatus === 'revoked'
      ? 'revoked'
      : hubEnabled
        ? 'connected'
        : 'disconnected';
  const revokedReason =
    status === 'revoked' && typeof rawHub.revokedReason === 'string'
      ? rawHub.revokedReason.trim().slice(0, 200)
      : '';

  const sshRemotes = Array.isArray(raw.sshRemotes)
    ? raw.sshRemotes
        .filter((r) => r && typeof r.sshHost === 'string' && r.sshHost.trim() && !r.sshHost.trim().startsWith('-'))
        .map((r) => ({
          sshHost: r.sshHost.trim(),
          deviceName:
            typeof r.deviceName === 'string' && r.deviceName.trim()
              ? r.deviceName.trim().slice(0, 64)
              : r.sshHost.trim(),
        }))
    : [];

  const rawQuota = raw.quota && typeof raw.quota === 'object' ? raw.quota : {};
  return {
    deviceId,
    deviceName,
    hub: {
      enabled: hubEnabled,
      url: hubUrl,
      hubId,
      hubName,
      deviceToken,
      shareTitles,
      status,
      revokedReason,
    },
    sshRemotes,
    quota: {
      enableCodex: rawQuota.enableCodex === undefined ? true : Boolean(rawQuota.enableCodex),
      enableAntigravityCli:
        rawQuota.enableAntigravityCli === undefined ? true : Boolean(rawQuota.enableAntigravityCli),
    },
  };
}

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function writeConfigAtomic(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmpPath = `${CONFIG_PATH}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmpPath, CONFIG_PATH);
      return;
    } catch (err) {
      lastErr = err;
      if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY')) {
        sleepSyncMs(40 * (attempt + 1));
        continue;
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }
  try { fs.unlinkSync(tmpPath); } catch {}
  throw lastErr;
}

export function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const fresh = defaultConfig();
    try {
      // Exclusive atomic create prevents concurrent Server + Sync Worker from generating split deviceIds!
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(fresh, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      return fresh;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      // Another process created config.json concurrently — read its authoritative deviceId below
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    throw new Error(`TokenBoard config at ${CONFIG_PATH} is corrupted JSON (${err.message}). Fix or remove it manually rather than regenerating a conflicting deviceId.`);
  }
  const norm = normalizeConfig(parsed);
  // Persist generated immutable deviceId once if missing in an existing pre-v2 config (or strip retired legacy hub.token)
  if (!parsed.deviceId || (parsed.hub && 'token' in parsed.hub)) {
    writeConfigAtomic(norm);
  }
  return norm;
}

export function saveConfig(nextPartial) {
  const current = loadConfig();
  const merged = normalizeConfig({
    ...current,
    ...nextPartial,
    // deviceId is immutable once created (cannot be overwritten via UI)
    deviceId: current.deviceId,
    hub: { ...current.hub, ...(nextPartial?.hub || {}) },
    quota: { ...current.quota, ...(nextPartial?.quota || {}) },
    sshRemotes: nextPartial?.sshRemotes !== undefined ? nextPartial.sshRemotes : current.sshRemotes,
  });
  writeConfigAtomic(merged);
  return merged;
}

export function getPublicConfig() {
  const cfg = loadConfig();
  return {
    deviceId: cfg.deviceId,
    deviceName: cfg.deviceName,
    os: detectOsLabel(),
    hub: {
      enabled: cfg.hub.enabled,
      url: cfg.hub.url,
      hubId: cfg.hub.hubId,
      hubName: cfg.hub.hubName,
      hasToken: Boolean(cfg.hub.deviceToken),
      shareTitles: cfg.hub.shareTitles,
      status: cfg.hub.status,
      revokedReason: cfg.hub.revokedReason,
    },
    sshRemotes: cfg.sshRemotes,
    quota: cfg.quota,
    configPath: CONFIG_PATH,
    dataDir: DATA_DIR,
    hostname: os.hostname(),
  };
}
