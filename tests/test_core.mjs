import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

import {
  openDatabase,
  upsertCalls,
  markFilesSynced,
  pruneSyncFiles,
  updateRenamedSessionTitles,
  getDataRev,
} from '../server/db.mjs';
import { convertLocalCacheCatalog, parseLitellmCatalog, backfillUnpricedCalls, ensurePricingLoaded, encodePricesJson } from '../server/pricing.mjs';
import { parseSingleCodexFile, parseLocalCodex, extractProjectFromCwd } from '../server/parsers/codex.mjs';
import { projectFromUriString } from '../server/parsers/antigravity.mjs';
import { runRemoteCollector, runSync } from '../server/sync.mjs';
import { handleSessionDetail, handleDashboard } from '../server/index.mjs';
import { parseCodexRpcRateLimits, normalizeCodexRateLimits } from '../server/quota.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-core-test-'));
let passed = 0;

function pass(name) {
  passed++;
  console.log(`  ✓ ${name}`);
}

try {
  console.log('\n=== TokenBoard Core Verification & Cross-Platform Tests ===');

  // 1. Atomic Pricing Lock + UPSERT WHERE zero-write-amplification
  const db = openDatabase(':memory:');
  const baseRow = {
    id: 'codex:dev_mac00000001:sess1:1',
    device: 'MacBook Pro',
    device_id: 'dev_mac00000001',
    tool: 'codex',
    model: 'gpt-6.3-astra',
    raw_model: 'gpt-6.3-astra',
    vendor: 'OpenAI',
    project: 'proj-a',
    session_id: 'dev_mac00000001:codex:sess1',
    session_title: 'Old Title',
    ts_ms: 1797200000000,
    date_local: '2026-12-14',
    hour_local: '2026-12-14 10:00',
    input_uncached: 1000,
    cache_read: 5000,
    cache_write: 0,
    output_visible: 200,
    reasoning: 50,
    cost_usd: 1.5,
    cache_saved_usd: 0.4,
    unpriced: false,
    pricing_date: '2026-12-14',
    rate_summary: '$8.00/M in · $0.400/M cache · $40.00/M out',
  };

  let r = upsertCalls(db, [baseRow]);
  assert.equal(r.changed, 1);
  const revAfterInsert = getDataRev(db);

  r = upsertCalls(db, [baseRow]);
  assert.equal(r.changed, 0, 'Unchanged row should not write');
  assert.equal(getDataRev(db), revAfterInsert, 'data_rev should not bump on 0 changes');
  pass('1a. UPSERT WHERE skips unchanged rows (0 write amplification)');

  r = upsertCalls(db, [{ ...baseRow, cost_usd: 9.99, pricing_date: '2026-12-15', rate_summary: '$16.00/M in' }]);
  assert.equal(r.changed, 0);
  let row = db.prepare('SELECT * FROM calls WHERE id = ?').get(baseRow.id);
  assert.equal(row.cost_usd, 1.5);
  assert.equal(row.pricing_date, '2026-12-14');
  pass('1b. Historical locked cost preserved when catalog price changes');

  r = upsertCalls(db, [{ ...baseRow, cost_usd: 0, cache_saved_usd: 0, unpriced: true, rate_summary: 'unpriced' }]);
  assert.equal(r.changed, 0);
  row = db.prepare('SELECT * FROM calls WHERE id = ?').get(baseRow.id);
  assert.equal(row.cost_usd, 1.5);
  assert.equal(row.unpriced, 0);
  pass('1c. Priced call never zeroed when offline pricing unavailable on unchanged tokens');

  r = upsertCalls(db, [{ ...baseRow, input_uncached: 2000, cost_usd: 0, cache_saved_usd: 0, unpriced: true, pricing_date: '2026-12-15', rate_summary: 'unpriced' }]);
  assert.equal(r.changed, 1);
  row = db.prepare('SELECT * FROM calls WHERE id = ?').get(baseRow.id);
  assert.equal(row.input_uncached, 2000);
  assert.equal(row.cost_usd, 0);
  assert.equal(row.unpriced, 1);
  assert.equal(row.rate_summary, 'unpriced');
  pass('1d. Changed tokens with unavailable pricing updates all 5 pricing columns atomically');

  const unkRow = {
    ...baseRow,
    id: 'codex:dev_mac00000001:sess1:2',
    model: 'unknown',
    raw_model: 'unknown',
    vendor: 'Other',
    cost_usd: 0,
    cache_saved_usd: 0,
    unpriced: true,
    rate_summary: 'unpriced',
  };
  upsertCalls(db, [unkRow]);
  upsertCalls(db, [{
    ...unkRow,
    model: 'gpt-6.3-astra',
    raw_model: 'gpt-6.3-astra',
    vendor: 'OpenAI',
    cost_usd: 2.34,
    cache_saved_usd: 0.5,
    unpriced: false,
    rate_summary: '$8.00/M in · $0.400/M cache · $40.00/M out',
  }]);
  row = db.prepare('SELECT * FROM calls WHERE id = ?').get(unkRow.id);
  assert.equal(row.model, 'gpt-6.3-astra');
  assert.equal(row.vendor, 'OpenAI');
  assert.equal(row.unpriced, 0);
  assert.equal(row.cost_usd, 2.34);
  pass('1e. Unknown model resolution atomically updates model, vendor, and pricing');

  markFilesSynced(db, [
    { file_key: 'dev_mac00000001:codex:/a.jsonl', device: 'dev_mac00000001', tool: 'codex', mtime_ms: 1, size: 10 },
    { file_key: 'dev_mac00000001:codex:/deleted.jsonl', device: 'dev_mac00000001', tool: 'codex', mtime_ms: 1, size: 10 },
  ]);
  const pruned = pruneSyncFiles(db, 'dev_mac00000001', 'codex', ['dev_mac00000001:codex:/a.jsonl']);
  assert.equal(pruned, 1);
  const renamed = updateRenamedSessionTitles(db, 'dev_mac00000001', 'codex', [['dev_mac00000001:codex:sess1', 'New Renamed Title']]);
  assert.equal(renamed, 2);
  row = db.prepare('SELECT session_title FROM calls WHERE id = ?').get(baseRow.id);
  assert.equal(row.session_title, 'New Renamed Title');
  pass('1f. Stale sync_files pruned and renamed session titles propagated');

  // 2. Codex mixed-event accounting, cumulative resets, and corrupted .zst checkpoint skip
  const fakeHome = path.join(tmpDir, 'fakehome');
  const codexSessDir = path.join(fakeHome, '.codex', 'sessions');
  const dshSessDir = path.join(fakeHome, '.dsh', 'sessions', 'dsh-s1');
  fs.mkdirSync(codexSessDir, { recursive: true });
  fs.mkdirSync(dshSessDir, { recursive: true });

  const mixedPath = path.join(codexSessDir, 'mixed.jsonl');
  fs.writeFileSync(mixedPath, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'mixed', cwd: 'C:\\Users\\Alice\\code\\demo-win', model: 'gpt-6.3-astra' } }),
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-12-14T10:00:00Z',
      payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 },
        total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 },
      }},
    }),
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-12-14T10:01:00Z',
      payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 150, cached_input_tokens: 60, output_tokens: 30, reasoning_output_tokens: 8 },
      }},
    }),
  ].join('\n') + '\n');

  const mixedRes = await parseSingleCodexFile(mixedPath, fs.statSync(mixedPath), 'WinBox', new Map(), { rawOnly: true, deviceId: 'dev_win00000001' });
  assert.equal(mixedRes.ok, true);
  assert.equal(mixedRes.calls.length, 2);
  assert.equal(mixedRes.calls[0].project, 'demo-win', 'Windows backslash cwd must extract basename cleanly');
  const mixedInSum = mixedRes.calls.reduce((s, c) => s + c.input_uncached + c.cache_read, 0);
  const mixedOutSum = mixedRes.calls.reduce((s, c) => s + c.output_visible + c.reasoning, 0);
  assert.equal(mixedInSum, 150);
  assert.equal(mixedOutSum, 30);
  pass('2a. Codex parser mixed last+total + Windows backslash project path verified');

  const resetPath = path.join(codexSessDir, 'reset.jsonl');
  fs.writeFileSync(resetPath, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'reset', cwd: '/Users/demo/code/demo', model: 'gpt-6.3-astra' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-14T10:00:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-14T10:01:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 5 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-14T10:02:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 30, cached_input_tokens: 0, output_tokens: 8 } } } }),
  ].join('\n') + '\n');

  const resetRes = await parseSingleCodexFile(resetPath, fs.statSync(resetPath), 'MacBook Pro', new Map(), { rawOnly: true });
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.calls.length, 3);
  assert.equal(resetRes.calls.reduce((s, c) => s + c.input_uncached + c.cache_read, 0), 130);
  pass('2b. Codex parser cumulative reset yields exact 130 tokens');

  // 2b2. Codex first last-only (10) -> total-only (15) MUST equal 15 (not 25!), plus forked_from_id must not throw TDZ ReferenceError!
  const forkLastPath = path.join(codexSessDir, 'fork_last.jsonl');
  fs.writeFileSync(forkLastPath, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'fork_last', forked_from_id: 'parent1', timestamp: '2026-12-14T10:01:00Z', cwd: '/Users/demo/code/demo', model: 'gpt-6.3-astra' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-14T10:00:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-14T10:02:00Z', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 15, cached_input_tokens: 0, output_tokens: 5 } } } }),
  ].join('\n') + '\n');
  const forkLastRes = await parseSingleCodexFile(forkLastPath, fs.statSync(forkLastPath), 'MacBook Pro', new Map(), { rawOnly: true });
  assert.equal(forkLastRes.ok, true, `Forked session failed: ${forkLastRes.error}`);
  assert.equal(forkLastRes.calls.length, 1);
  assert.equal(forkLastRes.calls[0].input_uncached, 5, 'Expected delta 15 - 10 = 5 after pre-fork last-only 10');
  pass('2b2. Codex forked session + first last-only baseline yields exact delta 5 (no TDZ error or double-count)');

  // 2b3. DSH multi-frame .zstd where a single JSON line crosses 2 zstd frames must decompress cleanly!
  const zlibMod = await import('node:zlib');
  const { parseLocalDsh } = await import('../server/parsers/dsh.mjs');
  const dshZstDir = path.join(fakeHome, '.dsh', 'sessions', 'dsh-multi');
  fs.mkdirSync(dshZstDir, { recursive: true });
  const jsonLine = JSON.stringify({ type: 'assistant/message', time: 1797200000000, data: { model: 'deepseek-flash', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 0 } } }) + '\n';
  const splitIdx = Math.floor(jsonLine.length / 2);
  const f1 = zlibMod.zstdCompressSync(Buffer.from(jsonLine.slice(0, splitIdx), 'utf8'));
  const f2 = zlibMod.zstdCompressSync(Buffer.from(jsonLine.slice(splitIdx), 'utf8'));
  fs.writeFileSync(path.join(dshZstDir, 'session.jsonl.zstd'), Buffer.concat([f1, f2]));
  const dshMultiRes = parseLocalDsh({ device: 'MacBook Pro', deviceId: 'dev_mac00000001', syncStateMap: new Map(), homeDir: fakeHome, rawOnly: true });
  assert.equal(dshMultiRes.calls.length, 1, 'Multi-frame zstd cache-only DSH record must parse cleanly');
  assert.equal(dshMultiRes.calls[0].cache_read, 50);
  assert.ok(!dshMultiRes.calls[0].id.includes('undefined'), `ID must not contain undefined: ${dshMultiRes.calls[0].id}`);
  pass('2b3. DSH multi-frame .zstd cross-frame JSON & cache-only call verified');

  const corruptZstPath = path.join(codexSessDir, 'corrupt.jsonl.zst');
  fs.writeFileSync(corruptZstPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]));
  const localCodexRes = await parseLocalCodex({ device: 'MacBook Pro', syncStateMap: new Map(), homeDir: fakeHome, rawOnly: true });
  assert.equal(localCodexRes.failedFiles.length, 1);
  assert.equal(localCodexRes.syncedFiles.some((f) => f.file_key.includes('corrupt.jsonl.zst')), false);
  assert.equal(localCodexRes.syncedFiles.length, 3);
  pass('2c. Corrupted .zst archive skipped without advancing sync_files checkpoint');

  // 2d. Windows cwd & file:/// URI cross-platform normalization tests
  assert.equal(extractProjectFromCwd('C:\\Users\\Bob\\Documents\\Codex\\2026-12-16'), 'Codex Quick Chat');
  assert.equal(extractProjectFromCwd('C:\\Users\\Bob\\AppData\\Local\\Temp\\bench-suite\\run1'), 'bench-suite');
  assert.equal(extractProjectFromCwd('C:\\Users\\Bob\\AppData\\Local\\Temp'), 'Temp / Scratch');
  assert.equal(extractProjectFromCwd('D:\\Projects\\TokenBoard\\'), 'TokenBoard');
  assert.equal(projectFromUriString('file:///c%3A/Users/Bob/workspace/my-win-app'), 'my-win-app');
  assert.equal(projectFromUriString('file:///C:/Users/Bob/.gemini/antigravity/scratch'), 'Antigravity Quick Chat');
  pass('2d. Cross-platform Windows CWD and Antigravity file:/// URI project extraction verified');

  // 2e. Remote Python collector parity (skip only if python3 not installed on Windows runner)
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const pyCheck = spawnSync(pyBin, ['--version'], { encoding: 'utf8' });
  if (pyCheck.status === 0) {
    const dshLogPath = path.join(dshSessDir, 'session.jsonl');
    fs.writeFileSync(dshLogPath, [
      JSON.stringify({ type: 'session', id: 'dsh-s1', cwd: '/home/user/code/myproj' }),
      JSON.stringify({ type: 'request/header', data: { header: { config: { model: 'deepseek-flash' } } } }),
      JSON.stringify({ type: 'user/message', data: { content: 'Test remote DSH' } }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: 1797200000000, data: { usage: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 2000, cacheWriteTokens: 0, reasoningTokens: 40 } } }),
    ].join('\n') + '\n');

    const pyScript = fs.readFileSync(path.join(ROOT, 'server', 'remote_collect.py'), 'utf8');
    const envelope = JSON.stringify({ code: pyScript, device: 'linux-host', forceFull: false, state: {} });
    const pyRun = spawnSync(pyBin, [
      '-c',
      'import sys,json; p=json.loads(sys.stdin.read()); exec(compile(p["code"],"remote_collect.py","exec"),{"__name__":"__main__","__tb_cfg__":p})',
    ], {
      input: envelope,
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      encoding: 'utf8',
    });
    assert.equal(pyRun.status, 0, `remote_collect.py failed: ${pyRun.stderr}`);
    const pyOut = JSON.parse(pyRun.stdout);
    const pyMixed = pyOut.calls.filter((c) => c.session_id === 'linux-host:codex:mixed');
    const pyReset = pyOut.calls.filter((c) => c.session_id === 'linux-host:codex:reset');
    const pyDsh = pyOut.calls.filter((c) => c.tool === 'dsh');
    assert.equal(pyMixed.reduce((s, c) => s + c.input_uncached + c.cache_read, 0), 150);
    assert.equal(pyReset.reduce((s, c) => s + c.input_uncached + c.cache_read, 0), 130);
    assert.ok(pyDsh.length >= 1);
    assert.ok(pyDsh.some((c) => c.project === 'myproj'));
    pass('2e. remote_collect.py Codex parity, corrupt zst skip, and DSH verified');
  }

  // 3. Pricing fallback schema normalization
  const normFallback = convertLocalCacheCatalog({
    prices: {
      'openai/gpt-6.2-sol': {
        inputCostPerToken: 2e-6,
        outputCostPerToken: 10e-6,
        cacheReadCostPerToken: 0.1e-6,
        priorityInputCostPerToken: 4e-6,
        flexInputCostPerToken: 1e-6,
      },
    },
  });
  assert.equal(normFallback['gpt-6.2-sol'].priorityMultiplier, 2);
  assert.equal(normFallback['gpt-6.2-sol'].flexMultiplier, 0.5);
  assert.equal(normFallback['gpt-6.2-sol'].ultrafastMultiplier, 1);
  pass('3a. Local cache pricing fallback preserves priority/ultrafast/flex multipliers');

  // 4. Stalled collector deadline & syncInFlight stronger flag queuing
  if (pyCheck.status === 0) {
    const t0 = Date.now();
    let timedOut = false;
    try {
      await runRemoteCollector('fake-host', 'linux-host', new Map(), false, {
        timeoutMs: 350,
        spawnCmd: pyBin,
        spawnArgsOverride: ['-c', 'import time; time.sleep(10)'],
      });
    } catch (err) {
      timedOut = err.message.includes('timed out');
    }
    const dt = Date.now() - t0;
    assert.equal(timedOut, true);
    assert.ok(dt < 3000, `Timeout should resolve quickly, took ${dt}ms`);
    pass(`4a. Stalled collector killed cleanly after ${dt}ms deadline`);
  }

  const callsLog = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const mockCollector = async (_host, _dev, _state, forceFull) => {
    callsLog.push({ forceFull });
    if (callsLog.length === 1) await firstGate;
    return { calls: [], syncedFiles: [], enumeratedByTool: {}, sessionTitlesByTool: {} };
  };
  const sshRemotesOverride = [{ sshHost: 'remote-host', deviceName: 'linux-host' }];
  const p1 = runSync({ forceFull: false, skipLocal: true, skipHub: true, skipQuota: true, sshRemotesOverride, remoteCollector: mockCollector, dbOverride: db });
  await new Promise((r) => setTimeout(r, 30));
  const p2 = runSync({ forceFull: true, refreshPricing: false, skipLocal: true, skipHub: true, skipQuota: true, sshRemotesOverride, remoteCollector: mockCollector, dbOverride: db });
  const p3 = runSync({ forceFull: false, skipLocal: true, skipHub: true, skipQuota: true, sshRemotesOverride, remoteCollector: mockCollector, dbOverride: db });
  releaseFirst();
  await Promise.all([p1, p2, p3]);
  assert.equal(callsLog.length, 2);
  assert.equal(callsLog[0].forceFull, false);
  assert.equal(callsLog[1].forceFull, true);
  pass('4b. syncInFlight queues stronger forceFull follow-up instead of dropping flags');

  // 5. Dashboard API correctness: numeric turn order, >400-day All-Time weekly rollup, modal rate
  const db2 = openDatabase(':memory:');
  const tiedRows = [];
  for (let i = 1; i <= 105; i++) {
    tiedRows.push({
      ...baseRow,
      id: `codex:dev_mac00000001:tied:${i}`,
      session_id: 'dev_mac00000001:codex:tied',
      ts_ms: 1797200000000,
      rate_summary: i <= 90 ? '$4.00/M in · $0.200/M cache · $20.00/M out' : i <= 100 ? '$8.00/M in · $0.400/M cache · $40.00/M out · Fast 2x' : '$6.00/M in · $0.300/M cache · $30.00/M out (>272k)',
    });
  }
  const oldTs = Date.now() - 520 * 86400 * 1000;
  const oldDate = new Date(oldTs);
  const oldDateStr = `${oldDate.getFullYear()}-${String(oldDate.getMonth() + 1).padStart(2, '0')}-${String(oldDate.getDate()).padStart(2, '0')}`;
  const nowDate = new Date();
  const nowDateStr = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`;
  tiedRows.push({
    ...baseRow,
    id: 'codex:dev_mac00000001:old:1',
    session_id: 'dev_mac00000001:codex:old',
    ts_ms: oldTs,
    date_local: oldDateStr,
    hour_local: `${oldDateStr} 10:00`,
  });
  tiedRows.push({
    ...baseRow,
    id: 'codex:dev_mac00000001:today:1',
    session_id: 'dev_mac00000001:codex:today',
    ts_ms: Date.now(),
    date_local: nowDateStr,
    hour_local: `${nowDateStr} 10:00`,
  });
  upsertCalls(db2, tiedRows);

  const detail = handleSessionDetail('dev_mac00000001:codex:tied', db2);
  assert.equal(detail.calls.length, 105);
  assert.equal(detail.calls[98].id, 'codex:dev_mac00000001:tied:99');
  assert.equal(detail.calls[99].id, 'codex:dev_mac00000001:tied:100');
  assert.equal(detail.calls[104].id, 'codex:dev_mac00000001:tied:105');
  pass('5a. Tied-timestamp session turns sorted numerically (#99 before #100)');

  const dashAll = handleDashboard(new URL('http://127.0.0.1:4848/api/dashboard?period=all'), db2);
  assert.equal(dashAll.series.granularity, 'week');
  const lastPoint = dashAll.series.points[dashAll.series.points.length - 1];
  assert.ok(Object.keys(lastPoint.values).length > 0);
  pass('5b. All-Time >400-day span rolls up weekly and retains latest usage');

  assert.equal(dashAll.models[0].rateSummary, '$4.00/M in · $0.200/M cache · $20.00/M out');
  assert.equal(dashAll.models[0].rateVariants, 4);
  pass('5c. Top Models Leaderboard reports modal rate + tier variant count');

  // 6. Codex live RPC & local-logs quota payload normalization
  const rpcParsed = parseCodexRpcRateLimits({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: 1797904833 },
      secondary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1797420000 },
      credits: { hasCredits: true, unlimited: false, balance: '4809.35264' },
      planType: 'prolite',
    },
  }, 1797402931455, 'MyMac');
  assert.equal(rpcParsed.sourceKind, 'codex-rpc');
  assert.equal(rpcParsed.planLabel, 'Pro 100');
  assert.equal(rpcParsed.creditsBalance, 4809.35);
  assert.equal(rpcParsed.windows.length, 2);
  assert.equal(rpcParsed.windows[0].label, 'Weekly');
  assert.equal(rpcParsed.windows[0].remainingPct, 69);
  assert.equal(rpcParsed.windows[0].resetsAtMs, 1797904833000);
  assert.equal(rpcParsed.windows[1].label, '5-hour');
  assert.equal(rpcParsed.windows[1].remainingPct, 87.5);
  const rpcByMap = parseCodexRpcRateLimits({
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1797904833 },
        planType: 'pro',
      },
    },
  });
  assert.equal(rpcByMap.planLabel, 'Pro 200');
  assert.equal(rpcByMap.windows[0].remainingPct, 50);
  const logParsed = normalizeCodexRateLimits({
    primary: { used_percent: 25, window_minutes: 10080, resets_at: 1797904833 },
    plan_type: 'plus',
  }, 1797400000000, 'MyMac');
  assert.equal(logParsed.sourceKind, 'local-logs');
  assert.equal(logParsed.planLabel, 'Plus');
  assert.equal(logParsed.windows[0].label, 'Weekly');
  pass('6a. Codex live RPC (camelCase + rateLimitsByLimitId) and local-logs quota normalization verified');

  // 7. LiteLLM alias_of pointer resolution + cycle guard + unpriced backfill (never rewriting locked priced rows)
  const aliasCatalog = parseLitellmCatalog({
    'gemini/gemini-4-helium': { alias_of: 'gemini/gemini-helium' },
    'gemini/gemini-helium': {
      input_cost_per_token: 1.5e-6,
      cache_read_input_token_cost: 7.5e-8,
      output_cost_per_token: 7.5e-6,
      input_cost_per_token_priority: 2.7e-6,
      input_cost_per_token_flex: 7.5e-7,
    },
    'custom/two-hop-alias': { alias_of: 'gemini/gemini-4-helium' },
    'custom/cycle-a': { alias_of: 'custom/cycle-b' },
    'custom/cycle-b': { alias_of: 'custom/cycle-a' },
  });
  assert.equal(aliasCatalog['gemini-4-helium'].input, 1.5e-6);
  assert.equal(aliasCatalog['gemini-4-helium'].cacheRead, 7.5e-8);
  assert.equal(aliasCatalog['gemini-4-helium'].output, 7.5e-6);
  assert.equal(aliasCatalog['gemini-4-helium'].priorityMultiplier, 1.8);
  assert.equal(aliasCatalog['gemini-4-helium'].flexMultiplier, 0.5);
  assert.equal(aliasCatalog['custom/two-hop-alias'].input, 1.5e-6);
  assert.equal(aliasCatalog['custom/cycle-a'], undefined);

  const db3 = openDatabase(path.join(tmpDir, 'backfill.sqlite'));
  db3.prepare(
    'INSERT INTO pricing_snapshots (effective_date, fetched_at, source, models_count, prices_json) VALUES (?, ?, ?, ?, ?)'
  ).run('2026-12-21', Date.now(), 'litellm-live', Object.keys(aliasCatalog).length, encodePricesJson(aliasCatalog));
  await ensurePricingLoaded(false, db3);
  upsertCalls(db3, [
    {
      ...baseRow,
      id: 'antigravity:dev_bf:s1:1',
      device: 'MyMac',
      device_id: 'dev_bf',
      tool: 'antigravity',
      model: 'gemini-4-helium',
      raw_model: 'gemini-4-helium',
      vendor: 'Google',
      session_id: 'dev_bf:antigravity:s1',
      input_uncached: 1_000_000,
      cache_read: 2_000_000,
      cache_write: 0,
      output_visible: 100_000,
      reasoning: 0,
      cost_usd: 0,
      cache_saved_usd: 0,
      unpriced: true,
      rate_summary: 'unpriced',
    },
    {
      ...baseRow,
      id: 'antigravity:dev_bf:s1:2',
      device: 'MyMac',
      device_id: 'dev_bf',
      tool: 'antigravity',
      model: 'gemini-4-helium',
      raw_model: 'gemini-4-helium',
      vendor: 'Google',
      session_id: 'dev_bf:antigravity:s1',
      input_uncached: 1_000_000,
      cache_read: 0,
      cache_write: 0,
      output_visible: 0,
      reasoning: 0,
      cost_usd: 9.99,
      cache_saved_usd: 0,
      unpriced: false,
      rate_summary: 'locked-old-rate',
    },
  ]);
  const bfCount = backfillUnpricedCalls(db3, { deviceId: 'dev_bf' });
  assert.equal(bfCount, 1);
  const bfRow1 = db3.prepare('SELECT cost_usd, unpriced, rate_summary FROM calls WHERE id = ?').get('antigravity:dev_bf:s1:1');
  const bfRow2 = db3.prepare('SELECT cost_usd, unpriced, rate_summary FROM calls WHERE id = ?').get('antigravity:dev_bf:s1:2');
  // 1M * $1.50 + 2M * $0.075 + 0.1M * $7.50 = $1.50 + $0.15 + $0.75 = $2.40
  assert.ok(Math.abs(bfRow1.cost_usd - 2.4) < 1e-6, `Expected $2.40, got ${bfRow1.cost_usd}`);
  assert.equal(bfRow1.unpriced, 0);
  assert.equal(bfRow2.cost_usd, 9.99);
  assert.equal(bfRow2.rate_summary, 'locked-old-rate');
  db3.close();
  pass('7a. LiteLLM alias_of resolution, cycle safety, and unpriced backfill preserving locked costs verified');

  db.close();
  db2.close();

  console.log(`\nALL ${passed} CORE TESTS PASSED!\n`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
