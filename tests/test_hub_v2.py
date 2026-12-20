import base64
import gzip
import json
import os
import shutil
import sys
import tempfile
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT_DIR, "server"))
import hub

tmp = tempfile.mkdtemp(prefix="tb-hub-v2-test-")
db_path = os.path.join(tmp, "hub.sqlite")
admin_token = "tb_adm_test_secret_123456"
store = hub.HubStore(
    db_path,
    hub_id="hub_test001",
    hub_name="Test Family Hub",
    public_url="http://127.0.0.1:0",
    self_device_id="dev_host00000001",
    self_device_name="hub-host",
    self_collect_enabled=True,
)
server = ThreadingHTTPServer(("127.0.0.1", 0), hub.make_handler(store, admin_token))
port = server.server_address[1]
store.public_url = f"http://127.0.0.1:{port}"
t = threading.Thread(target=server.serve_forever, daemon=True)
t.start()

base = f"http://127.0.0.1:{port}"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def req(path, method="GET", body=None, auth=None, use_gzip=False, raw_resp=False):
    headers = {"Accept-Encoding": "gzip"}
    if auth:
        headers["Authorization"] = f"Bearer {auth}"
    data = None
    if body is not None:
        raw = json.dumps(body).encode("utf-8")
        if use_gzip:
            data = gzip.compress(raw)
            headers["Content-Encoding"] = "gzip"
        else:
            data = raw
        headers["Content-Type"] = "application/json"
    r = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with opener.open(r, timeout=5) as resp:
            content = resp.read()
            if resp.headers.get("Content-Encoding") == "gzip":
                content = gzip.decompress(content)
            return resp.status, (content.decode("utf-8") if raw_resp else json.loads(content.decode("utf-8")))
    except urllib.error.HTTPError as e:
        raw_err = e.read()
        if e.headers.get("Content-Encoding") == "gzip":
            raw_err = gzip.decompress(raw_err)
        return e.code, json.loads(raw_err.decode("utf-8"))

try:
    print("\n=== Hub v2 Protocol, Security & Edge-Case Tests ===")

    st, d = req("/api/health")
    assert st == 200 and d["version"] == "2.0.0" and d["hubId"] == "hub_test001"
    st, html = req("/admin", raw_resp=True)
    assert st == 200 and "TokenBoard Hub Admin" in html
    assert "onclick=" not in html, "hub_admin.html must have ZERO inline onclick handlers!"
    st, _ = req("/api/admin/overview")
    assert st == 401
    st, _ = req("/api/admin/overview", auth="wrong")
    assert st == 403
    st, ov = req("/api/admin/overview", auth=admin_token)
    assert st == 200 and ov["hubId"] == "hub_test001"

    legacy_cfg_path = os.path.join(tmp, "legacy_hub_config.json")
    with open(legacy_cfg_path, "w", encoding="utf-8") as fp:
        json.dump({"bindHost": "127.0.0.1", "port": 4850, "token": "legacy_shared_v1_secret", "selfDeviceName": "hub-host"}, fp)
    upgraded = hub.load_or_upgrade_hub_config(legacy_cfg_path)
    assert upgraded["adminToken"].startswith("tb_adm_")
    assert upgraded["adminToken"] != "legacy_shared_v1_secret"
    assert "token" not in upgraded
    print("  ✓ 1. Health, XSS-free /admin UI, Admin auth, and legacy token retirement verified")

    st, inv = req("/api/admin/invites", method="POST", auth=admin_token, body={"label": "Family Test", "maxUses": 3, "expiresInHours": 24})
    assert st == 200 and inv["inviteUri"].startswith("tb-invite://")
    b64 = inv["inviteUri"][len("tb-invite://"):]
    b64 += "=" * ((4 - len(b64) % 4) % 4)
    decoded = json.loads(base64.urlsafe_b64decode(b64).decode("utf-8"))
    assert decoded["u"] == base and decoded["c"] == inv["inviteCode"]

    st, ja = req("/api/cluster/join", method="POST", body={
        "inviteCode": decoded["c"], "deviceId": "dev_alice0000001", "deviceName": "MacBook Pro", "os": "macOS", "shareTitles": True
    })
    assert st == 200 and ja["deviceToken"].startswith("tb_dev_") and ja["deviceName"] == "MacBook Pro"
    tok_a = ja["deviceToken"]

    st, hijack = req("/api/cluster/join", method="POST", body={
        "inviteCode": decoded["c"], "deviceId": "dev_alice0000001", "deviceName": "Hijacker", "os": "Windows"
    })
    assert st == 409 and hijack["code"] == "device_already_active"

    st, jb = req("/api/cluster/join", method="POST", body={
        "inviteCode": decoded["c"], "deviceId": "dev_bob000000002", "deviceName": "MacBook Pro", "os": "Windows", "shareTitles": False
    })
    assert st == 200 and jb["deviceToken"].startswith("tb_dev_") and jb["deviceName"] != "MacBook Pro"
    tok_b = jb["deviceToken"]

    st, jc = req("/api/cluster/join", method="POST", body={
        "inviteCode": decoded["c"], "deviceId": "dev_charlie00003", "deviceName": "dev_bob000000002", "os": "Linux"
    })
    assert st == 200
    tok_c = jc["deviceToken"]
    st, jd = req("/api/cluster/join", method="POST", body={
        "inviteCode": decoded["c"], "deviceId": "dev_dave00000004", "deviceName": "Dave Box", "os": "Linux"
    })
    assert st == 403 and "maximum uses" in jd["error"]
    print(f"  ✓ 2. Invite decode, active device anti-takeover (409), disambiguation ({jb['deviceName']}), and maxUses verified")

    row_a = {
        "id": "codex:dev_alice0000001:s1:1",
        "device": "MacBook Pro",
        "device_id": "dev_alice0000001",
        "tool": "codex",
        "model": "gpt-6.3-astra",
        "raw_model": "gpt-6.3-astra",
        "vendor": "OpenAI",
        "project": "demo",
        "session_id": "dev_alice0000001:codex:s1",
        "session_title": "Alice Secret Plan",
        "ts_ms": 1797300000000,
        "date_local": "2026-12-16",
        "hour_local": "2026-12-16 02:00",
        "input_uncached": 1000, "cache_read": 5000, "cache_write": 0, "output_visible": 200, "reasoning": 50,
        "cost_usd": 1.25, "cache_saved_usd": 0.3, "unpriced": 0,
        "pricing_date": "2026-12-16", "rate_summary": "$8.00/M in",
    }
    spoof_id = {**row_a, "id": "codex:dev_bob000000002:s9:1"}
    spoof_sid = {**row_a, "id": "codex:dev_alice0000001:s1:2", "session_id": "dev_bob000000002:codex:s9"}
    spoof_mid = {**row_a, "id": "codex:dev_bob000000002:dev_alice0000001:1"}
    st, p_a = req("/api/cluster/push", method="POST", auth=tok_a, body={"shareTitles": True, "calls": [row_a, spoof_id, spoof_sid, spoof_mid]}, use_gzip=True)
    assert st == 200 and p_a["accepted"] == 1 and p_a["rejected"] == 3 and p_a["changed"] == 1

    row_b = {**row_a, "id": "codex:dev_bob000000002:s2:1", "device": jb["deviceName"], "device_id": "dev_bob000000002", "session_id": "dev_bob000000002:codex:s2", "session_title": "Bob Secret"}
    st, p_b = req("/api/cluster/push", method="POST", auth=tok_b, body={"shareTitles": False, "calls": [row_b]}, use_gzip=True)
    assert st == 200 and p_b["accepted"] == 1 and p_b["changed"] == 1

    st, pull_a = req("/api/cluster/pull?after_seq=0", auth=tok_a)
    assert st == 200 and len(pull_a["rows"]) == 1 and pull_a["rows"][0]["session_title"] == "Private Session"
    print("  ✓ 3. Strict id & session_id prefix ownership (accepted=1, rejected=3) + anonymized pull verified")

    st, rn = req("/api/cluster/rename-device", method="POST", auth=tok_a, body={"deviceName": "Alice-Studio"})
    assert st == 200 and rn["changed"] == 1
    st, bob_leave = req("/api/cluster/leave", method="POST", auth=tok_b, body={"purgeHubData": False})
    assert st == 200 and bob_leave["deviceId"] == "dev_bob000000002"
    st, c_ok = req("/api/cluster/status", auth=tok_c)
    assert st == 200 and c_ok["ok"] is True
    st, b_err = req("/api/cluster/status", auth=tok_b)
    assert st == 401 and b_err["code"] == "device_revoked"
    print("  ✓ 4. Strict device_id leave/revoke (no device_name ambiguity collision) verified")

    st, inv2 = req("/api/admin/invites", method="POST", auth=admin_token, body={"label": "Rejoin Test", "maxUses": 5, "expiresInHours": 24})
    st, a_leave = req("/api/cluster/leave", method="POST", auth=tok_a, body={"purgeHubData": False})
    assert st == 200
    st, c_before = req("/api/cluster/pull?after_seq=0", auth=tok_c)
    seq_before = c_before["nextSeq"]

    st, a_rejoin = req("/api/cluster/join", method="POST", body={
        "inviteCode": inv2["inviteCode"], "deviceId": "dev_alice0000001", "deviceName": "Alice-Private-Mac", "os": "macOS", "shareTitles": False
    })
    assert st == 200 and a_rejoin["deviceName"] == "Alice-Private-Mac"
    tok_a2 = a_rejoin["deviceToken"]

    st, c_after = req(f"/api/cluster/pull?after_seq={seq_before}", auth=tok_c)
    assert st == 200
    assert any(r["id"] == row_a["id"] and r["session_title"] == "Private Session" and r["device"] == "Alice-Private-Mac" for r in c_after["rows"])
    assert any(e["type"] == "rename" and e["deviceId"] == "dev_alice0000001" and e["payload"]["deviceName"] == "Alice-Private-Mac" for e in c_after["events"])
    print("  ✓ 5. Rejoin with shareTitles=False & new name atomically anonymizes history + emits rename event")

    seq_c2 = c_after["nextSeq"]
    st, kick = req("/api/admin/devices/dev_alice0000001/revoke", method="POST", auth=admin_token, body={"purgeData": True})
    assert st == 200 and kick["purgedCalls"] == 1
    st, a_rev = req("/api/cluster/status", auth=tok_a2)
    assert st == 401 and a_rev["code"] == "device_revoked"
    st, c_purge = req(f"/api/cluster/pull?after_seq={seq_c2}", auth=tok_c)
    assert any(e["type"] == "purge_device" and e["deviceId"] == "dev_alice0000001" for e in c_purge["events"])
    print("  ✓ 6. Admin revoke+purge returns 401 device_revoked & broadcasts purge_device cleanly")

    store.conn.execute(
        """INSERT INTO calls (id, device, device_id, tool, model, raw_model, vendor, project, session_id, session_title,
           ts_ms, date_local, hour_local, input_uncached, cache_read, cache_write, output_visible, reasoning,
           cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary, hub_seq)
           VALUES ('codex:LegacyMac:s0:1', 'LegacyMac', '', 'codex', 'gpt-6.3-astra', 'gpt-6.3-astra', 'OpenAI', 'p',
           'LegacyMac:codex:s0', 'Old Session', 1797200000000, '2026-12-14', '2026-12-14 10:00',
           100, 200, 0, 50, 0, 0.77, 0.1, 0, '2026-12-14', '$8.00/M in', 1)"""
    )
    store.conn.commit()
    mig = store.migrate_legacy_device("LegacyMac", "dev_legacymac0001", os_name="macOS")
    assert mig["callsMigrated"] == 1
    row_mig = store.conn.execute("SELECT id, device, device_id, session_id, cost_usd, pricing_date FROM calls WHERE device_id = 'dev_legacymac0001'").fetchone()
    assert row_mig["id"] == "codex:dev_legacymac0001:s0:1"
    assert row_mig["session_id"] == "dev_legacymac0001:codex:s0"
    assert abs(row_mig["cost_usd"] - 0.77) < 1e-9 and row_mig["pricing_date"] == "2026-12-14"
    st, j_mig = req("/api/cluster/join", method="POST", body={
        "inviteCode": inv2["inviteCode"], "deviceId": "dev_legacymac0001", "deviceName": "LegacyMac", "os": "macOS", "shareTitles": True
    })
    assert st == 200 and j_mig["deviceToken"].startswith("tb_dev_")
    print("  ✓ 7. Zero-loss migrate_legacy_device preserves locked pricing & allows first invite binding")

    # 8. Hub runtime self-rename via /api/admin/rename-self (409 collision guard + config persistence + rename event)
    cfg_path_test = os.path.join(tmp, "hub_config.json")
    with open(cfg_path_test, "w", encoding="utf-8") as fp:
        json.dump({"hubId": store.hub_id, "hubName": store.hub_name, "selfDeviceId": store.self_device_id, "selfDeviceName": store.self_device_name}, fp)
    store.config_path = cfg_path_test
    # Insert a call belonging to the Hub host itself
    store.upsert_calls(store.self_device_id, store.self_device_name, [{
        "id": f"codex:{store.self_device_id}:selfs1:1",
        "device": store.self_device_name,
        "device_id": store.self_device_id,
        "tool": "codex",
        "model": "gpt-6.3-astra",
        "raw_model": "gpt-6.3-astra",
        "vendor": "OpenAI",
        "project": "hub-proj",
        "session_id": f"{store.self_device_id}:codex:selfs1",
        "session_title": "Hub Local Session",
        "ts_ms": 1797200000500,
        "date_local": "2026-12-14",
        "hour_local": "2026-12-14 10:00",
        "input_uncached": 500,
        "cache_read": 0,
        "cache_write": 0,
        "output_visible": 100,
        "reasoning": 0,
        "cost_usd": 0.42,
        "cache_saved_usd": 0.0,
        "unpriced": False,
        "pricing_date": "2026-12-14",
        "rate_summary": "$8.00/M in",
    }], share_titles=True)
    st, c_pre = req("/api/cluster/pull?after_seq=0", auth=tok_c)
    seq_pre_rename = c_pre["nextSeq"]
    # 409 collision against active device LegacyMac
    st, dup_ren = req("/api/admin/rename-self", method="POST", auth=admin_token, body={"deviceName": "LegacyMac"})
    assert st == 409, f"Expected 409 on active name collision, got {st}: {dup_ren}"
    # Successful live rename
    st, self_ren = req("/api/admin/rename-self", method="POST", auth=admin_token, body={"deviceName": "Ubuntu-Workstation"})
    assert st == 200 and self_ren["deviceName"] == "Ubuntu-Workstation" and self_ren["changed"] == 1
    with open(cfg_path_test, "r", encoding="utf-8") as fp:
        persisted_cfg = json.load(fp)
    assert persisted_cfg["selfDeviceName"] == "Ubuntu-Workstation"
    st, ov = req("/api/admin/overview", auth=admin_token)
    assert st == 200 and ov["hubDevice"] == "Ubuntu-Workstation"
    st, c_post = req(f"/api/cluster/pull?after_seq={seq_pre_rename}", auth=tok_c)
    assert any(
        e["type"] == "rename" and e["deviceId"] == store.self_device_id and e["payload"]["deviceName"] == "Ubuntu-Workstation"
        for e in c_post["events"]
    )
    print("  ✓ 8. Hub runtime rename-self updates DB, persists hub_config.json, guards 409 & broadcasts rename event")

    # 9. Hub save_pricing_snapshot backfills unpriced=1 calls, bumps hub_seq, and preserves locked unpriced=0 rows
    st, pre_bf_pull = req("/api/cluster/pull?after_seq=0", auth=tok_c)
    seq_pre_bf = pre_bf_pull["nextSeq"]
    store.upsert_calls(store.self_device_id, store.self_device_name, [
        {
            "id": f"antigravity:{store.self_device_id}:unp1:1",
            "device": store.self_device_name,
            "device_id": store.self_device_id,
            "tool": "antigravity",
            "model": "future-model-x",
            "raw_model": "future-model-x",
            "vendor": "Other",
            "project": "hub-proj",
            "session_id": f"{store.self_device_id}:antigravity:unp1",
            "session_title": "Future Model Session",
            "ts_ms": 1797200001000,
            "date_local": "2026-12-20",
            "hour_local": "2026-12-20 10:00",
            "input_uncached": 1000000,
            "cache_read": 0,
            "cache_write": 0,
            "output_visible": 100000,
            "reasoning": 0,
            "cost_usd": 0.0,
            "cache_saved_usd": 0.0,
            "unpriced": True,
            "pricing_date": "2026-12-20",
            "rate_summary": "unpriced",
        },
        {
            "id": f"antigravity:{store.self_device_id}:unp1:2",
            "device": store.self_device_name,
            "device_id": store.self_device_id,
            "tool": "antigravity",
            "model": "future-model-x",
            "raw_model": "future-model-x",
            "vendor": "Other",
            "project": "hub-proj",
            "session_id": f"{store.self_device_id}:antigravity:unp1",
            "session_title": "Future Model Session",
            "ts_ms": 1797200002000,
            "date_local": "2026-12-20",
            "hour_local": "2026-12-20 10:00",
            "input_uncached": 1000000,
            "cache_read": 0,
            "cache_write": 0,
            "output_visible": 0,
            "reasoning": 0,
            "cost_usd": 7.77,
            "cache_saved_usd": 0.0,
            "unpriced": False,
            "pricing_date": "2026-12-20",
            "rate_summary": "locked-rate",
        },
    ], share_titles=True)
    new_cat = json.dumps({"future-model-x": {"input": 2e-6, "output": 10e-6, "cacheRead": 0.1e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False}})
    store.save_pricing_snapshot("2026-12-21", new_cat, models_count=1, source="test-push")
    st, post_bf_pull = req(f"/api/cluster/pull?after_seq={seq_pre_bf}", auth=tok_c)
    by_id = {r["id"]: r for r in post_bf_pull["rows"]}
    r_bf = by_id[f"antigravity:{store.self_device_id}:unp1:1"]
    r_locked = by_id[f"antigravity:{store.self_device_id}:unp1:2"]
    assert r_bf["unpriced"] == 0 and abs(r_bf["cost_usd"] - 3.0) < 1e-6, f"Expected backfilled $3.00, got {r_bf}"
    assert r_locked["unpriced"] == 0 and abs(r_locked["cost_usd"] - 7.77) < 1e-6 and r_locked["rate_summary"] == "locked-rate"
    print("  ✓ 9. Hub save_pricing_snapshot backfills unpriced=1 calls, bumps hub_seq, and preserves locked costs")

    print("\nALL 9 HUB V2 SECURITY & PROTOCOL TESTS PASSED!\n")
finally:
    server.shutdown()
    store.close()
    shutil.rmtree(tmp, ignore_errors=True)
