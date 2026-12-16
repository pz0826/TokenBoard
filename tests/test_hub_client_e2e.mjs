import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-client-e2e-'));
process.env.TOKEN_BOARD_DATA_DIR = path.join(tmpDir, 'data-a');

const { normalizeConfig, loadConfig } = await import('../server/config.mjs');
const { openDatabase, upsertCalls, upsertDeviceRecord, purgeRemoteDevicesData, getMeta } = await import('../server/db.mjs');
const { joinHubWithInvite, syncWithHub } = await import('../server/hub-client.mjs');

function makeCall(devId, devName, idx, title = 'Work') {
  return {
    id: `codex:${devId}:sess1:${idx}`,
    device: devName,
    device_id: devId,
    tool: 'codex',
    model: 'gpt-6.3-astra',
    raw_model: 'gpt-6.3-astra',
    vendor: 'OpenAI',
    project: 'demo',
    session_id: `${devId}:codex:sess1`,
    session_title: title,
    ts_ms: 1797300000000 + idx * 1000,
    date_local: '2026-12-16',
    hour_local: '2026-12-16 02:00',
    input_uncached: 100,
    cache_read: 500,
    cache_write: 0,
    output_visible: 50,
    reasoning: 10,
    cost_usd: 0.12,
    cache_saved_usd: 0.04,
    unpriced: false,
    pricing_date: '2026-12-16',
    rate_summary: '$8.00/M in',
  };
}

let hubProc = null;

try {
  console.log('\n=== Hub v2 <-> Node Client E2E Regression Tests ===');

  const normLegacy = normalizeConfig({
    deviceName: 'MyMac',
    hub: { enabled: true, url: 'http://127.0.0.1:4850', token: 'old_v1_shared_token' },
  });
  assert.equal(normLegacy.hub.enabled, false);
  assert.equal(normLegacy.hub.deviceToken, '');
  assert.equal(normLegacy.hub.status, 'disconnected');
  console.log('  ✓ 1. Legacy v1 hub.token cleanly retires into disconnected pending-join state');

  const cfgDir = path.join(tmpDir, 'data-a');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), '{broken json');
  assert.throws(() => loadConfig(), /corrupted JSON/i);
  fs.unlinkSync(path.join(cfgDir, 'config.json'));
  console.log('  ✓ 2. Corrupted config.json throws error rather than regenerating deviceId');

  const dbScope = openDatabase(':memory:');
  upsertDeviceRecord(dbScope, { deviceId: 'dev_local00000001', deviceName: 'LocalMac', isLocal: true, source: 'local' });
  upsertDeviceRecord(dbScope, { deviceId: 'ssh-box', deviceName: 'ssh-box', isLocal: false, source: 'ssh' });
  upsertDeviceRecord(dbScope, { deviceId: 'dev_remote0000002', deviceName: 'FamilyPC', isLocal: false, source: 'hub' });
  upsertCalls(dbScope, [
    makeCall('dev_local00000001', 'LocalMac', 1),
    makeCall('ssh-box', 'ssh-box', 1),
    makeCall('dev_remote0000002', 'FamilyPC', 1),
  ]);
  dbScope.exec(`
    INSERT INTO calls (id, device, device_id, tool, model, raw_model, vendor, project, session_id, session_title,
      ts_ms, date_local, hour_local, input_uncached, cache_read, cache_write, output_visible, reasoning,
      cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary, sync_rev)
    VALUES ('codex:OldLocal:s:1', 'OldLocal', '', 'codex', 'gpt-6.3-astra', 'gpt-6.3-astra', 'OpenAI', 'p',
      'OldLocal:codex:s', 'Legacy', 1797200000000, '2026-12-14', '2026-12-14 10:00',
      10, 0, 0, 5, 0, 0.01, 0, 0, '2026-12-14', '$8.00/M in', 0)
  `);
  const purged = purgeRemoteDevicesData(dbScope, 'dev_local00000001');
  assert.equal(purged.callsDeleted, 1);
  const remIds = dbScope.prepare('SELECT id FROM calls ORDER BY id').all().map((r) => r.id);
  assert.deepEqual(remIds, ['codex:OldLocal:s:1', 'codex:dev_local00000001:sess1:1', 'codex:ssh-box:sess1:1']);
  dbScope.close();
  console.log('  ✓ 3. purgeRemoteDevicesData strictly preserves local, SSH, and unmigrated rows');

  const hubDir = path.join(tmpDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const hubPort = 18450 + Math.floor(Math.random() * 1000);
  const adminToken = 'tb_adm_e2e_test_999';
  const hubCfgPath = path.join(hubDir, 'hub_config.json');
  fs.writeFileSync(
    hubCfgPath,
    JSON.stringify({
      hubId: 'hub_e2e_01',
      hubName: 'E2E Hub',
      bindHost: '127.0.0.1',
      port: hubPort,
      publicUrl: `http://127.0.0.1:${hubPort}`,
      adminToken,
      selfDeviceId: 'dev_hubhost000001',
      selfDeviceName: 'HubHost',
      selfCollectEnabled: false,
      dbPath: path.join(hubDir, 'hub.sqlite'),
    })
  );
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  hubProc = spawn(pyBin, [path.join(ROOT, 'server', 'hub.py'), '--config', hubCfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const hubUrl = `http://127.0.0.1:${hubPort}`;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${hubUrl}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }

  const invResp = await fetch(`${hubUrl}/api/admin/invites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'E2E', maxUses: 10, expiresInHours: 24 }),
  }).then((r) => r.json());
  assert.ok(invResp.inviteUri.startsWith('tb-invite://'));

  const cfgA = { deviceId: 'dev_clientA000001', deviceName: 'ClientA', hub: { shareTitles: true } };
  const joinA = await joinHubWithInvite(cfgA, { inviteString: invResp.inviteUri });
  cfgA.hub = { enabled: true, url: hubUrl, hubId: joinA.hubId, hubName: joinA.hubName, deviceToken: joinA.deviceToken, shareTitles: true };

  const cfgB = { deviceId: 'dev_clientB000002', deviceName: 'ClientB', hub: { shareTitles: true } };
  const joinB = await joinHubWithInvite(cfgB, { inviteString: invResp.inviteUri });
  cfgB.hub = { enabled: true, url: hubUrl, hubId: joinB.hubId, hubName: joinB.hubName, deviceToken: joinB.deviceToken, shareTitles: true };

  const dbA = openDatabase(':memory:');
  const dbB = openDatabase(':memory:');

  const bulkCalls = [];
  for (let i = 1; i <= 1250; i++) {
    bulkCalls.push(makeCall(cfgA.deviceId, cfgA.deviceName, i));
  }
  upsertCalls(dbA, bulkCalls, { syncRevOverride: 0 });
  const push1 = await syncWithHub(dbA, cfgA);
  assert.equal(push1.ok, true);
  assert.equal(push1.pushedCalls, 1250);
  const push2 = await syncWithHub(dbA, cfgA);
  assert.equal(push2.pushedCalls, 0);
  console.log('  ✓ 4. Keyset (sync_rev, id) pagination uploaded 1,250 sync_rev=0 rows cleanly (0 on 2nd sync)');

  upsertCalls(dbB, [makeCall(cfgB.deviceId, cfgB.deviceName, 1, 'Before Purge')]);
  await syncWithHub(dbB, cfgB);
  const pullA1 = await syncWithHub(dbA, cfgA);
  assert.equal(pullA1.pulledCalls, 1);

  const kickRes = await fetch(`${hubUrl}/api/admin/devices/${cfgB.deviceId}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ purgeData: true }),
  }).then((r) => r.json());
  assert.equal(kickRes.ok, true);

  const rejoinB = await joinHubWithInvite({ ...cfgB, hub: { shareTitles: true } }, { inviteString: invResp.inviteUri });
  cfgB.hub.deviceToken = rejoinB.deviceToken;
  const dbB2 = openDatabase(':memory:');
  upsertCalls(dbB2, [makeCall(cfgB.deviceId, cfgB.deviceName, 2, 'After Rejoin')]);
  await syncWithHub(dbB2, cfgB);

  const pullA2 = await syncWithHub(dbA, cfgA);
  assert.equal(pullA2.ok, true);
  const bRowsOnA = dbA.prepare('SELECT id, session_title FROM calls WHERE device_id = ?').all(cfgB.deviceId);
  assert.equal(bRowsOnA.length, 1);
  assert.equal(bRowsOnA[0].id, `codex:${cfgB.deviceId}:sess1:2`);
  assert.equal(bRowsOnA[0].session_title, 'After Rejoin');
  assert.ok(Number(getMeta(dbA, 'hub_pull_seq', 0)) >= pullA2.hubSeq);
  console.log('  ✓ 5. Strict seq-ordered pull applies purge_device BEFORE post-rejoin rows in one atomic transaction');

  dbA.close();
  dbB.close();
  dbB2.close();
  console.log('\nALL 5 NODE CLIENT <-> HUB V2 E2E TESTS PASSED!\n');
} finally {
  if (hubProc) {
    try { hubProc.kill('SIGTERM'); } catch {}
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
