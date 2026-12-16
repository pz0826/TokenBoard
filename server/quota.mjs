import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { getMeta, setMeta } from './db.mjs';
import { scanLatestCodexRateLimits } from './parsers/codex.mjs';

const CLI_CACHE_TTL_MS = 4 * 60_000;
let cachedAgyResult = null;
let cachedAgyAt = 0;
let cachedCodexRpcResult = null;
let cachedCodexRpcAt = 0;

function stripProxyEnv() {
  const clean = { ...process.env };
  for (const k of [
    'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE',
    'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH', 'AWS_CA_BUNDLE', 'GIT_SSL_CAINFO',
    'PIP_CERT', 'REQUESTS_CA_BUNDLE',
  ]) {
    delete clean[k];
  }
  return clean;
}

function hasProxyEnvVars() {
  return Boolean(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy);
}

function quoteWinCmdArg(arg) {
  return `"${String(arg).replace(/"/g, '""')}"`;
}

function resolveCliInvocation(binPath, args) {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  if (isWinBatch) {
    const cmdLine = [quoteWinCmdArg(binPath), ...args.map(quoteWinCmdArg)].join(' ');
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      extraOpts: { windowsVerbatimArguments: true },
      isWinBatch: true,
    };
  }
  return { file: binPath, args, extraOpts: {}, isWinBatch: false };
}

function formatCodexPlanLabel(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const lower = raw
    .trim()
    .toLowerCase()
    .replace(/[_-]usage[_-]based$/, '')
    .replace(/^self[_-]serve[_-]/, '');
  const map = {
    free: 'Free',
    go: 'Go',
    plus: 'Plus',
    prolite: 'Pro 100',
    pro_lite: 'Pro 100',
    'pro-lite': 'Pro 100',
    pro100: 'Pro 100',
    pro_100: 'Pro 100',
    'pro-100': 'Pro 100',
    pro: 'Pro 200',
    pro200: 'Pro 200',
    pro_200: 'Pro 200',
    'pro-200': 'Pro 200',
    pro500: 'Pro 500',
    pro_500: 'Pro 500',
    'pro-500': 'Pro 500',
    promax: 'Pro Max',
    pro_max: 'Pro Max',
    'pro-max': 'Pro Max',
    team: 'Team',
    business: 'Business',
    enterprise: 'Enterprise',
    edu: 'Edu',
  };
  if (map[lower]) return map[lower];
  return lower.replace(/(^|[_-])\w/g, (m) => m.replace(/[_-]/, ' ').toUpperCase());
}

export function formatGooglePlanLabel(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower.includes('ultra')) {
    if (lower.includes('20x')) return 'Google AI Ultra 20x';
    return 'Google AI Ultra';
  }
  if (lower.includes('ai pro') || lower === 'pro' || lower.includes('g1-pro') || lower.includes('google_ai_pro') || lower.includes('google-ai-pro') || lower.includes('pro-tier') || lower.includes('pro_tier')) {
    return 'Google AI Pro';
  }
  if (lower.includes('ai plus') || lower === 'plus' || lower.includes('g1-plus') || lower.includes('google_ai_plus') || lower.includes('google-ai-plus') || lower.includes('plus-tier') || lower.includes('plus_tier')) {
    return 'Google AI Plus';
  }
  if (lower.includes('enterprise') || lower.includes('workspace')) {
    return 'Workspace Enterprise';
  }
  if (lower === 'free' || lower === 'standard' || lower.includes('free-tier') || lower.includes('free_tier') || lower.includes('legacy-tier')) {
    return 'Free';
  }
  return trimmed;
}

function windowLabelFromMinutes(mins) {
  const m = Number(mins) || 0;
  if (m <= 0) return 'Quota';
  if (m >= 290 && m <= 310) return '5-hour';
  if (m >= 1400 && m <= 1480) return 'Daily';
  if (m >= 10000 && m <= 10200) return 'Weekly';
  if (m < 120) return `${Math.round(m)}m`;
  if (m < 1440) return `${Math.round(m / 60)}-hour`;
  return `${Math.round(m / 1440)}-day`;
}

export function normalizeCodexRateLimits(rawLimits, observedAtMs, sourceDevice = '', sourceKind = 'local-logs') {
  if (!rawLimits || typeof rawLimits !== 'object') return null;
  const windows = [];

  const pushWin = (w, fallbackLabel) => {
    if (!w || typeof w !== 'object') return;
    const used = Number(w.used_percent ?? w.usedPercent);
    if (!Number.isFinite(used)) return;
    const clampedUsed = Math.max(0, Math.min(100, used));
    const remainingPct = +(100 - clampedUsed).toFixed(1);
    const resetSec = Number(w.resets_at ?? w.reset_at ?? w.resetsAt);
    const resetsAtMs =
      Number.isFinite(resetSec) && resetSec > 0
        ? resetSec > 1e12
          ? Math.round(resetSec)
          : Math.round(resetSec * 1000)
        : null;
    const windowMins = Number(w.window_minutes ?? w.windowDurationMins ?? w.window_duration_mins);
    const label = Number.isFinite(windowMins) && windowMins > 0 ? windowLabelFromMinutes(windowMins) : fallbackLabel;
    const bucketId = String(w.limit_id ?? w.limitId ?? (Number.isFinite(windowMins) && windowMins > 0 ? windowMins : fallbackLabel));
    windows.push({
      bucketId,
      label,
      usedPct: +clampedUsed.toFixed(1),
      remainingPct,
      resetsAtMs,
    });
  };

  pushWin(rawLimits.primary, 'Primary');
  pushWin(rawLimits.secondary, 'Secondary');

  let creditsBalance = null;
  if (rawLimits.credits && typeof rawLimits.credits === 'object') {
    const bal = Number(rawLimits.credits.balance);
    if (Number.isFinite(bal) && bal > 0) {
      creditsBalance = +bal.toFixed(2);
    }
  }

  if (windows.length === 0 && creditsBalance === null) return null;
  return {
    provider: 'codex',
    label: 'Codex',
    status: 'connected',
    planLabel: formatCodexPlanLabel(rawLimits.plan_type ?? rawLimits.planType),
    windows,
    creditsBalance,
    observedAtMs: observedAtMs || Date.now(),
    sourceDevice,
    sourceKind,
  };
}

export function parseCodexRpcRateLimits(rpcResult, observedAtMs = Date.now(), sourceDevice = '') {
  if (!rpcResult || typeof rpcResult !== 'object') return null;
  const byId = rpcResult.rateLimitsByLimitId && typeof rpcResult.rateLimitsByLimitId === 'object'
    ? rpcResult.rateLimitsByLimitId
    : null;
  const rawLimits =
    rpcResult.rateLimits ||
    rpcResult.rate_limits ||
    byId?.codex ||
    (byId ? Object.values(byId).find((v) => v && typeof v === 'object') : null);
  if (!rawLimits) return null;
  return normalizeCodexRateLimits(rawLimits, observedAtMs, sourceDevice, 'codex-rpc');
}

let cachedWinPackagedCodexBins = undefined; // undefined = not resolved yet, [] = checked & none found
let cachedWorkingCodexBin = null;

function findWindowsPackagedCodexBinaries(home) {
  if (cachedWinPackagedCodexBins !== undefined) {
    return cachedWinPackagedCodexBins.filter((p) => fs.existsSync(p));
  }
  const found = [];
  // 1. Official Microsoft Store / MSIX Codex Desktop App (OpenAI.Codex)
  try {
    const loc = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (loc) {
      const candidate = path.join(loc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(candidate)) found.push(candidate);
    }
  } catch {}

  // 2. Official OpenAI Codex IDE extension fallback (VS Code / Cursor / Antigravity), newest version first
  const extRoots = [
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.cursor', 'extensions'),
    path.join(home, '.antigravity', 'extensions'),
  ];
  const extMatches = [];
  for (const root of extRoots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root)) {
        if (!entry.toLowerCase().startsWith('openai.chatgpt-')) continue;
        const bin = path.join(root, entry, 'bin', 'windows-x86_64', 'codex.exe');
        if (fs.existsSync(bin)) {
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(bin).mtimeMs; } catch {}
          extMatches.push({ bin, mtimeMs, entry });
        }
      }
    } catch {}
  }
  extMatches.sort((a, b) => b.mtimeMs - a.mtimeMs || b.entry.localeCompare(a.entry));
  for (const m of extMatches) {
    if (!found.includes(m.bin)) found.push(m.bin);
  }

  cachedWinPackagedCodexBins = found;
  return found;
}

export function findCodexBinaries() {
  const results = [];
  const pushIfExists = (p) => {
    if (p && fs.existsSync(p) && !results.includes(p)) results.push(p);
  };
  if (cachedWorkingCodexBin) pushIfExists(cachedWorkingCodexBin);
  if (process.env.CODEX_BIN) pushIfExists(process.env.CODEX_BIN);

  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const candidates = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'codex', 'codex.exe'),
        path.join(process.env.APPDATA || '', 'npm', 'codex.cmd'),
        path.join(home, '.local', 'bin', 'codex.exe'),
      ]
    : isMac
      ? [
          '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
          '/Applications/Codex.app/Contents/Resources/codex',
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
          path.join(home, '.local', 'bin', 'codex'),
          path.join(home, '.npm-global', 'bin', 'codex'),
        ]
      : [
          path.join(home, '.local', 'bin', 'codex'),
          path.join(home, '.npm-global', 'bin', 'codex'),
          '/usr/local/bin/codex',
          '/usr/bin/codex',
        ];
  for (const c of candidates) pushIfExists(c);

  const pathEnv = (process.env.PATH || '').split(path.delimiter);
  const binNames = isWin ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex'];
  for (const dir of pathEnv) {
    if (!dir) continue;
    for (const binName of binNames) pushIfExists(path.join(dir, binName));
  }
  if (isWin) {
    for (const p of findWindowsPackagedCodexBinaries(home)) pushIfExists(p);
  }
  return results;
}

export function findCodexBinary() {
  return findCodexBinaries()[0] || null;
}

function terminateChildAndWait(child, isWinBatch) {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) {
    return Promise.resolve();
  }
  return new Promise((done) => {
    let resolved = false;
    const doneOnce = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(hardTimer);
      clearTimeout(forceTimer);
      done();
    };
    child.once('exit', doneOnce);
    child.once('close', doneOnce);

    try { child.stdin?.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}

    const forceTimer = setTimeout(() => {
      if (resolved || child.exitCode !== null || child.signalCode !== null) return doneOnce();
      if (process.platform === 'win32' && isWinBatch && child.pid) {
        try {
          execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 1500 }, () => {});
        } catch {}
      }
      try { child.kill('SIGKILL'); } catch {}
    }, 250);
    forceTimer.unref?.();

    const hardTimer = setTimeout(doneOnce, 450);
    hardTimer.unref?.();
  });
}

function queryCodexAppServerOnce(codexBin, envOverride = undefined) {
  return new Promise((resolve) => {
    const inv = resolveCliInvocation(codexBin, ['app-server', '--listen', 'stdio://']);
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let child = null;
    let timer = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      terminateChildAndWait(child, inv.isWinBatch).finally(() => resolve(payload));
    };

    try {
      child = spawn(inv.file, inv.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...inv.extraOpts,
        ...(envOverride ? { env: envOverride } : {}),
      });
    } catch (e) {
      return finish({ ok: false, spawnErr: true, error: e?.message || 'Failed to spawn codex app-server' });
    }

    // Register error/exit handlers BEFORE touching stdio streams (guards against EMFILE where streams are undefined)
    child.on('error', (err) => {
      finish({ ok: false, spawnErr: true, error: err?.message || 'codex app-server spawn error' });
    });
    child.on('exit', (code) => {
      if (!settled) {
        const msg = stderrBuf.trim().slice(0, 200) || `codex app-server exited (${code ?? 'signal'})`;
        finish({ ok: false, error: msg });
      }
    });

    if (!child.stdin || !child.stdout || !child.stderr) {
      return finish({ ok: false, error: 'codex app-server failed to attach stdio pipes' });
    }

    timer = setTimeout(() => {
      finish({ ok: false, error: 'codex app-server timed out after 12s' });
    }, 12_000);

    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 8192) stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      if (stdoutBuf.length > 512 * 1024) {
        return finish({ ok: false, error: 'codex app-server output exceeded buffer limit' });
      }
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('{')) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            return finish({ ok: false, error: msg.error.message || 'initialize failed' });
          }
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }) + '\n');
          } catch (e) {
            return finish({ ok: false, error: e?.message || 'Failed to write RPC request' });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            return finish({ ok: false, error: msg.error.message || 'account/rateLimits/read failed' });
          }
          return finish({ ok: true, result: msg.result });
        }
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'tokenboard', version: '1.5.0' } },
        }) + '\n'
      );
    } catch (e) {
      finish({ ok: false, error: e?.message || 'Failed to write initialize request' });
    }
  });
}

export async function fetchCodexLiveQuota({ force = false, sourceDevice = '' } = {}) {
  const now = Date.now();
  if (!force && cachedCodexRpcResult && now - cachedCodexRpcAt < CLI_CACHE_TTL_MS) {
    return cachedCodexRpcResult;
  }

  const codexBins = findCodexBinaries();
  if (codexBins.length === 0) {
    const res = { ok: false, reason: 'cli_not_installed', error: 'codex CLI not found' };
    cachedCodexRpcResult = res;
    cachedCodexRpcAt = now;
    return res;
  }

  let out = { ok: false, error: 'codex CLI failed' };
  for (const codexBin of codexBins) {
    out = await queryCodexAppServerOnce(codexBin);
    const firstErrLower = String(out.error || '').toLowerCase();
    const isAuthErrFirst =
      firstErrLower.includes('sign in') ||
      firstErrLower.includes('login') ||
      firstErrLower.includes('unauthenticated') ||
      firstErrLower.includes('401') ||
      firstErrLower.includes('not logged in') ||
      firstErrLower.includes('missing auth');

    if (!out.ok && !out.spawnErr && !isAuthErrFirst && hasProxyEnvVars()) {
      const directOut = await queryCodexAppServerOnce(codexBin, stripProxyEnv());
      if (directOut.ok) out = directOut;
    }

    if (out.ok) {
      cachedWorkingCodexBin = codexBin;
      break;
    }
    // If an executable failed to spawn/execute (e.g. Windows Store MSIX EACCES), try next candidate binary!
    const errLowerTry = String(out.error || '').toLowerCase();
    const isExecFail =
      Boolean(out.spawnErr) ||
      errLowerTry.includes('eacces') ||
      errLowerTry.includes('eperm') ||
      errLowerTry.includes('access is denied') ||
      errLowerTry.includes('access denied') ||
      errLowerTry.includes('unknown subcommand') ||
      errLowerTry.includes('unrecognized subcommand');
    if (isExecFail) {
      if (cachedWorkingCodexBin === codexBin) cachedWorkingCodexBin = null;
      continue;
    }
    break;
  }

  if (!out.ok) {
    const errLower = String(out.error || '').toLowerCase();
    const isAuthErr =
      errLower.includes('sign in') ||
      errLower.includes('login') ||
      errLower.includes('unauthenticated') ||
      errLower.includes('401') ||
      errLower.includes('not logged in') ||
      errLower.includes('missing auth');
    const res = {
      ok: false,
      reason: isAuthErr ? 'not_logged_in' : 'unavailable',
      error: String(out.error || 'Codex RPC failed').slice(0, 180),
    };
    cachedCodexRpcResult = res;
    cachedCodexRpcAt = now;
    return res;
  }

  const parsed = parseCodexRpcRateLimits(out.result, now, sourceDevice);
  const res = parsed
    ? { ok: true, provider: parsed }
    : { ok: false, reason: 'unavailable', error: 'No rate limit windows returned by codex app-server' };
  cachedCodexRpcResult = res;
  cachedCodexRpcAt = now;
  return res;
}

function findAgyBinary() {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || '', 'antigravity', 'bin', 'agy.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'bin', 'agy.exe'),
        path.join(home, '.local', 'bin', 'agy.exe'),
        path.join(home, '.antigravity', 'bin', 'agy.exe'),
        path.join(process.env.APPDATA || '', 'npm', 'agy.cmd'),
      ]
    : [
        path.join(home, '.local', 'bin', 'agy'),
        '/opt/homebrew/bin/agy',
        '/usr/local/bin/agy',
        '/usr/bin/agy',
      ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  // Check PATH directories
  const pathEnv = (process.env.PATH || '').split(path.delimiter);
  const binNames = isWin ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  for (const dir of pathEnv) {
    if (!dir) continue;
    for (const binName of binNames) {
      const full = path.join(dir, binName);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function parseIsoOrEpochMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return val > 1e12 ? Math.round(val) : Math.round(val * 1000);
  }
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > 86400_000) return ms;
  }
  return null;
}

function shortenAgyGroupName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  if (lower.startsWith('gemini')) return 'Gemini';
  if (lower.includes('claude') && lower.includes('gpt')) return 'Claude/GPT';
  if (lower.includes('claude')) return 'Claude';
  return s.replace(/\s+models$/i, '');
}

function shortenAgyWindowName(b) {
  const win = String(b?.window || '').trim().toLowerCase();
  if (win === '5h' || win === '5-hour') return '5-hour';
  if (win === 'weekly' || win === '7d') return 'Weekly';
  if (win === 'daily' || win === '24h') return 'Daily';
  const raw = String(b?.displayName || b?.display_name || b?.name || b?.label || b?.id || b?.bucketId || b?.bucket_id || '').trim();
  if (/five\s*hour|5\s*h/i.test(raw)) return '5-hour';
  if (/weekly/i.test(raw)) return 'Weekly';
  return raw || 'Quota';
}

export function parseAgyUsagePayload(rawJson) {
  const root =
    rawJson?.command?.data ||
    rawJson?.command_result ||
    rawJson?.result?.command_result ||
    (rawJson?.response && typeof rawJson.response === 'object' ? rawJson.response : null) ||
    rawJson ||
    {};

  const groups = Array.isArray(root.groups)
    ? root.groups
    : Array.isArray(root.buckets)
      ? [{ name: '', buckets: root.buckets }]
      : [];
  const windows = [];

  for (const g of groups) {
    const gName = shortenAgyGroupName(g?.displayName || g?.display_name || g?.name || '');
    const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
    // Sort 5-hour before Weekly within each group for immediate scannability
    const orderedBuckets = [...buckets].sort((a, b) => {
      const rank = (x) => (String(x?.window || '').toLowerCase() === '5h' ? 0 : 1);
      return rank(a) - rank(b);
    });
    for (const b of orderedBuckets) {
      // Skip disabled buckets (e.g. 5h bucket disabled when weekly limit is exhausted)
      if (b?.disabled === true) continue;
      const fracRaw =
        b?.remainingFraction ??
        b?.remaining_fraction ??
        b?.remaining?.remainingFraction ??
        b?.remaining?.remaining_fraction;
      const frac = Number(fracRaw);
      if (!Number.isFinite(frac)) continue;
      const clampedRem = Math.max(0, Math.min(1, frac)) * 100;
      const resetVal = b?.resetTime ?? b?.reset_time ?? b?.remaining?.resetTime ?? b?.remaining?.reset_time;
      const resetsAtMs = parseIsoOrEpochMs(resetVal);
      const bName = shortenAgyWindowName(b);
      const label = [gName, bName].filter(Boolean).join(' · ') || 'Quota';
      const bucketId = String(b?.id || b?.bucketId || b?.bucket_id || label);
      windows.push({
        bucketId,
        label,
        remainingPct: +clampedRem.toFixed(1),
        usedPct: +(100 - clampedRem).toFixed(1),
        resetsAtMs,
      });
    }
  }

  const rawPlanLabel =
    root.planName ||
    root.plan_name ||
    root.userTier?.name ||
    root.user_tier?.name ||
    root.userTier?.id ||
    root.user_tier?.id ||
    root.tier ||
    null;

  return { planLabel: formatGooglePlanLabel(rawPlanLabel), windows };
}

export async function fetchAntigravityCliQuota({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedAgyResult && now - cachedAgyAt < CLI_CACHE_TTL_MS) {
    return cachedAgyResult;
  }

  const agyBin = findAgyBinary();
  if (!agyBin) {
    const isWin = process.platform === 'win32';
    const res = {
      provider: 'antigravity',
      label: 'Antigravity',
      status: 'cli_not_installed',
      planLabel: null,
      windows: [],
      observedAtMs: now,
      sourceKind: 'agy-cli',
      installHint: isWin
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | sh',
    };
    cachedAgyResult = res;
    cachedAgyAt = now;
    return res;
  }

  const runCmd = (args, envOverride = undefined) =>
    new Promise((resolve) => {
      const inv = resolveCliInvocation(agyBin, args);
      execFile(
        inv.file,
        inv.args,
        {
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          ...inv.extraOpts,
          ...(envOverride ? { env: envOverride } : {}),
        },
        (err, stdout, stderr) => {
          resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), code: err?.code });
        }
      );
    });

  let out = await runCmd(['usage', '--json']);
  const firstErrLower = `${out.stderr} ${out.stdout}`.toLowerCase();
  // Only fall back to --output-format json if the CLI explicitly rejects --json
  if ((!out.ok || !out.stdout.trim()) && (firstErrLower.includes('unknown flag') || firstErrLower.includes('flag provided but not defined'))) {
    out = await runCmd(['usage', '--output-format', 'json']);
  }

  // If a dead/unreachable local proxy env var broke the network request, retry once with direct connection!
  const hasProxyEnv = hasProxyEnvVars();
  const errLowerAfter = `${out.stderr} ${out.stdout}`.toLowerCase();
  const isAuthErrFirst = errLowerAfter.includes('sign in') || errLowerAfter.includes('login') || errLowerAfter.includes('auth');
  if ((!out.ok || !out.stdout.trim().startsWith('{')) && !isAuthErrFirst && hasProxyEnv) {
    const directOut = await runCmd(['usage', '--json'], stripProxyEnv());
    if (directOut.ok && directOut.stdout.trim().startsWith('{')) {
      out = directOut;
    }
  }

  const loginCmd =
    process.platform === 'win32'
      ? 'agy login'
      : agyBin.startsWith(os.homedir())
        ? '~/.local/bin/agy login'
        : 'agy login';
  const combinedOut = `${out.stderr} ${out.stdout}`.toLowerCase();
  const isAuthErr = combinedOut.includes('sign in') || combinedOut.includes('login') || combinedOut.includes('auth');

  if (!out.ok || !out.stdout.trim() || (isAuthErr && !out.stdout.trim().startsWith('{'))) {
    const res = {
      provider: 'antigravity',
      label: 'Antigravity',
      status: isAuthErr ? 'not_logged_in' : 'unavailable',
      planLabel: null,
      windows: [],
      observedAtMs: now,
      sourceKind: 'agy-cli',
      installHint: isAuthErr ? loginCmd : (out.stderr || out.stdout).trim().slice(0, 140),
    };
    cachedAgyResult = res;
    cachedAgyAt = now;
    return res;
  }

  try {
    const parsedJson = JSON.parse(out.stdout.trim());
    const { planLabel, windows } = parseAgyUsagePayload(parsedJson);
    const res = {
      provider: 'antigravity',
      label: 'Antigravity',
      status: windows.length > 0 ? 'connected' : 'unavailable',
      planLabel,
      windows,
      observedAtMs: now,
      sourceKind: 'agy-cli',
    };
    cachedAgyResult = res;
    cachedAgyAt = now;
    return res;
  } catch (e) {
    const res = {
      provider: 'antigravity',
      label: 'Antigravity',
      status: 'unavailable',
      planLabel: null,
      windows: [],
      observedAtMs: now,
      sourceKind: 'agy-cli',
      installHint: `Failed to parse agy usage JSON: ${e.message}`,
    };
    cachedAgyResult = res;
    cachedAgyAt = now;
    return res;
  }
}

export async function refreshQuotaSnapshot(db, cfg, { observedCodex = null, forceCli = false } = {}) {
  const prev = getMeta(db, 'quota_snapshot', null);
  const prevCodex = prev?.providers?.find((p) => p.provider === 'codex') || null;
  const providers = [];

  // 1. Codex quota: prefer live 0-token `codex app-server` RPC (always up-to-date across devices!),
  //    falling back gracefully to local session log rate_limits if CLI isn't installed or offline.
  if (cfg?.quota?.enableCodex !== false) {
    const deviceLabel = cfg?.deviceName || os.hostname();
    const prevCodexFreshRpc =
      !forceCli &&
      prevCodex &&
      prevCodex.sourceKind === 'codex-rpc' &&
      prevCodex.status === 'connected' &&
      !prevCodex.stale &&
      prevCodex.observedAtMs &&
      Date.now() - prevCodex.observedAtMs < CLI_CACHE_TTL_MS;

    let codexProvider = null;

    if (prevCodexFreshRpc) {
      // Even inside the 4-min RPC cache window, if a local prompt JUST produced a newer rate_limits event, reflect it!
      if (observedCodex && (observedCodex.tsMs || 0) > prevCodex.observedAtMs) {
        let localFresh = normalizeCodexRateLimits(observedCodex.rateLimits, observedCodex.tsMs, observedCodex.device, 'local-logs');
        if (localFresh && !localFresh.planLabel && prevCodex.planLabel) {
          localFresh = { ...localFresh, planLabel: prevCodex.planLabel };
        }
        codexProvider = localFresh || prevCodex;
      } else {
        codexProvider = prevCodex;
      }
    } else {
      const liveRpc = await fetchCodexLiveQuota({ force: forceCli, sourceDevice: deviceLabel });
      if (liveRpc.ok && liveRpc.provider) {
        codexProvider = liveRpc.provider;
        if (!codexProvider.planLabel && prevCodex?.planLabel) {
          codexProvider = { ...codexProvider, planLabel: prevCodex.planLabel };
        }
      } else if (liveRpc.reason === 'not_logged_in') {
        // Authoritative logged-out response from Codex CLI: do not display stale logged-out account limits as connected
        codexProvider = {
          provider: 'codex',
          label: 'Codex',
          status: 'not_logged_in',
          planLabel: null,
          windows: [],
          observedAtMs: Date.now(),
          sourceDevice: deviceLabel,
          sourceKind: 'codex-rpc',
          installHint: 'codex login',
        };
      } else {
        // Fallback to local session log extraction (when Codex CLI isn't installed or offline/transient error)
        let bestRaw = observedCodex;
        if (!bestRaw) {
          bestRaw = scanLatestCodexRateLimits({ device: deviceLabel });
        }
        let localCandidate = bestRaw
          ? normalizeCodexRateLimits(bestRaw.rateLimits, bestRaw.tsMs, bestRaw.device, 'local-logs')
          : null;

        // Some Codex CLI builds emit plan_type: null on incremental rate_limits events; preserve last known planLabel
        if (localCandidate && !localCandidate.planLabel) {
          if (prevCodex?.planLabel) {
            localCandidate = { ...localCandidate, planLabel: prevCodex.planLabel };
          } else {
            const scanned = scanLatestCodexRateLimits({ device: deviceLabel });
            const scannedLabel = formatCodexPlanLabel(scanned?.rateLimits?.plan_type);
            if (scannedLabel) localCandidate = { ...localCandidate, planLabel: scannedLabel };
          }
        }

        if (localCandidate && (!prevCodex || localCandidate.observedAtMs >= (prevCodex.observedAtMs || 0))) {
          codexProvider = localCandidate;
        } else if (prevCodex && prevCodex.status === 'connected' && prevCodex.windows?.length > 0) {
          // Keep last known good snapshot; mark stale only on transient live-RPC errors (not when CLI simply isn't installed)
          codexProvider = liveRpc.reason === 'unavailable'
            ? { ...prevCodex, stale: true, lastError: liveRpc.error || 'Transient Codex refresh failure' }
            : prevCodex;
        }
      }
    }

    if (codexProvider) {
      providers.push(codexProvider);
    }
  }

  // 2. Antigravity quota (official `agy usage --json` CLI with cross-process 4-min cache & transient error preservation!)
  if (cfg?.quota?.enableAntigravityCli !== false) {
    const prevAgy = prev?.providers?.find((p) => p.provider === 'antigravity') || null;
    const prevAgyFresh =
      !forceCli &&
      prevAgy &&
      prevAgy.status === 'connected' &&
      !prevAgy.stale &&
      prevAgy.observedAtMs &&
      Date.now() - prevAgy.observedAtMs < CLI_CACHE_TTL_MS;
    if (prevAgyFresh) {
      providers.push(prevAgy);
    } else {
      const agy = await fetchAntigravityCliQuota({ force: forceCli });
      // Never wipe a previously connected quota snapshot on transient network/proxy hiccups!
      if (agy.status === 'unavailable' && prevAgy && prevAgy.status === 'connected' && prevAgy.windows?.length > 0) {
        providers.push({
          ...prevAgy,
          stale: true,
          lastError: agy.installHint || 'Transient refresh failure',
        });
      } else {
        providers.push(agy);
      }
    }
  }

  // Re-read latest config & snapshot before persisting so an overlapping refresh never resurrects a disabled provider
  let latestQuotaCfg = cfg?.quota || {};
  try {
    const liveCfg = loadConfig();
    if (liveCfg?.quota) latestQuotaCfg = liveCfg.quota;
  } catch {}
  const allowCodex = latestQuotaCfg.enableCodex !== false;
  const allowAgy = latestQuotaCfg.enableAntigravityCli !== false;

  const latestSaved = getMeta(db, 'quota_snapshot', null);
  const mergedMap = new Map();
  for (const p of latestSaved?.providers || []) {
    if (p.provider === 'codex' && !allowCodex) continue;
    if (p.provider === 'antigravity' && !allowAgy) continue;
    mergedMap.set(p.provider, p);
  }
  for (const p of providers) {
    if (p.provider === 'codex' && !allowCodex) continue;
    if (p.provider === 'antigravity' && !allowAgy) continue;
    const cur = mergedMap.get(p.provider);
    if (!cur || forceCli || p.status !== cur.status || (p.observedAtMs || 0) >= (cur.observedAtMs || 0)) {
      mergedMap.set(p.provider, p);
    }
  }

  const snapshot = {
    updatedAt: Date.now(),
    providers: [...mergedMap.values()],
  };
  setMeta(db, 'quota_snapshot', snapshot);
  return snapshot;
}

export function getCachedQuotaSnapshot(db) {
  return getMeta(db, 'quota_snapshot', { updatedAt: null, providers: [] });
}
