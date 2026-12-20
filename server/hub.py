#!/usr/bin/env python3
"""
TokenBoard Family Tailscale Hub v2.0 (Python 3.8+ stdlib-only, ~20 MB RAM).
- Binds strictly to your private Tailscale IPv4 interface (default 127.0.0.1).
- Immutable device_id identity + Invite Code -> Per-Device Bearer Token issuance.
- Two-way disconnect: Hub /admin UI & CLI can revoke/purge any device; clients can leave cleanly.
- Optional self-collection of local host logs every 5 minutes (Antigravity + Codex + DSH).
- O(delta) gzipped push/pull sync + ordered hub_events stream (rename / purge_device).
"""

import argparse
import base64
import gzip
import hashlib
import hmac
import json
import os
import platform
import re
import secrets
import signal
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

try:
    import remote_collect
except ImportError:
    remote_collect = None

DEVICE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{8,64}$")

BUILTIN_PRICES = {
    "gemini-4-carbon": {"input": 4e-6, "output": 20e-6, "cacheRead": 0.2e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "gemini-4-neon": {"input": 3e-6, "output": 15e-6, "cacheRead": 0.15e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "gemini-4-argon": {"input": 2e-6, "output": 10e-6, "cacheRead": 0.1e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "gemini-4-hydrogen": {"input": 0.5e-6, "output": 3e-6, "cacheRead": 0.025e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "gemini-4-helium": {
        "input": 1.5e-6, "output": 7.5e-6, "cacheRead": 0.075e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False,
        "priorityMultiplier": 1.8, "flexMultiplier": 0.5,
    },
    "gemini-3.1-pro-preview": {
        "input": 2e-6, "output": 12e-6, "cacheRead": 0.2e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False,
        "tier": {"threshold": 200000, "input": 4e-6, "output": 18e-6, "cacheRead": 0.4e-6, "cacheWrite": 0.0},
    },
    "gemini-3.8-flash": {"input": 0.5e-6, "output": 3e-6, "cacheRead": 0.05e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "gemini-3-flash": {"input": 0.5e-6, "output": 3e-6, "cacheRead": 0.05e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "claude-sonnet-4-6": {
        "input": 3e-6, "output": 15e-6, "cacheRead": 0.3e-6, "cacheWrite": 3.75e-6, "cacheWriteExplicit": True,
        "tier": {"threshold": 200000, "input": 6e-6, "output": 22.5e-6, "cacheRead": 0.6e-6, "cacheWrite": 7.5e-6},
    },
    "claude-opus-4-6": {"input": 5e-6, "output": 25e-6, "cacheRead": 0.5e-6, "cacheWrite": 6.25e-6, "cacheWriteExplicit": True},
    "deepseek-flash": {"input": 0.28e-6, "output": 0.42e-6, "cacheRead": 0.028e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "deepseek-chat": {"input": 0.28e-6, "output": 0.42e-6, "cacheRead": 0.028e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
    "deepseek-reasoner": {"input": 0.28e-6, "output": 0.42e-6, "cacheRead": 0.028e-6, "cacheWrite": 0.0, "cacheWriteExplicit": False},
}

MODEL_ALIASES = {
    "gemini-3.1-pro-high": "gemini-3.1-pro-preview",
    "gemini-3.1-pro-low": "gemini-3.1-pro-preview",
    "gemini-3.8-flash-high": "gemini-3.8-flash",
    "gemini-3.8-flash-medium": "gemini-3.8-flash",
    "gemini-3.8-flash-low": "gemini-3.8-flash",
    "gemini-3-flash-a": "gemini-3-flash",
    "gemini-3-flash-d": "gemini-3-flash",
    "claude-opus-4-6-thinking": "claude-opus-4-6",
    "claude-sonnet-4-6-thinking": "claude-sonnet-4-6",
}

PRICING_LOOKUP_ALIASES = {
    "codex-auto-review": "gpt-5.6-luna",
}

PREFIX_RE = re.compile(r"^(openrouter/|vertex_ai/|gemini/|google/|openai/|anthropic/|deepseek/)+", re.I)


def hash_secret(raw):
    return hashlib.sha256(str(raw).encode("utf-8")).hexdigest()


def encode_invite_uri(public_url, invite_code, hub_name=""):
    payload = {"u": public_url.rstrip("/"), "c": invite_code}
    if hub_name:
        payload["n"] = hub_name
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    return f"tb-invite://{b64}"


def detect_os_label():
    s = platform.system().lower()
    if s == "darwin":
        return "macOS"
    if s == "windows":
        return "Windows"
    if s == "linux":
        return "Linux"
    return platform.system() or "Unknown"


def local_date_str(ts_ms):
    dt = datetime.fromtimestamp(ts_ms / 1000.0)
    return dt.strftime("%Y-%m-%d")


def local_hour_str(ts_ms):
    dt = datetime.fromtimestamp(ts_ms / 1000.0)
    return dt.strftime("%Y-%m-%d %H:00")


def normalize_model_name(raw):
    if not raw:
        return "unknown"
    m = PREFIX_RE.sub("", str(raw).strip()).lower()
    return MODEL_ALIASES.get(m, m)


def infer_vendor(model):
    m = (model or "").lower()
    if "gemini" in m or "gemma" in m:
        return "Google"
    if "gpt" in m or "codex" in m or re.match(r"^o[134](-|$)", m):
        return "OpenAI"
    if any(k in m for k in ("claude", "sonnet", "opus", "haiku")):
        return "Anthropic"
    if "deepseek" in m:
        return "DeepSeek"
    if "qwen" in m:
        return "Alibaba"
    if "kimi" in m or "moonshot" in m:
        return "Moonshot"
    if "grok" in m:
        return "xAI"
    if "glm" in m or "zhipu" in m:
        return "Zhipu"
    return "Other"


def lookup_price(model, price_map):
    if not price_map:
        price_map = BUILTIN_PRICES
    raw_norm = normalize_model_name(model)
    m = PRICING_LOOKUP_ALIASES.get(raw_norm, raw_norm)
    if m in price_map:
        return m, price_map[m]

    stripped = re.sub(r"-tiered-(high|medium|low)$", "", m)
    stripped = re.sub(r"-(high|medium|low|thinking)$", "", stripped)
    if stripped in price_map:
        return stripped, price_map[stripped]

    dotted = re.sub(r"-(\d+)-(\d+)$", r"-\1.\2", stripped)
    if dotted in price_map:
        return dotted, price_map[dotted]
    hyphenated = re.sub(r"-(\d+)\.(\d+)$", r"-\1-\2", stripped)
    if hyphenated in price_map:
        return hyphenated, price_map[hyphenated]

    best_key = None
    for k in price_map.keys():
        if m.startswith(k + "-") or stripped.startswith(k + "-"):
            if best_key is None or len(k) > len(best_key):
                best_key = k
    if best_key is not None:
        return best_key, price_map[best_key]

    if stripped in BUILTIN_PRICES:
        return stripped, BUILTIN_PRICES[stripped]
    return None, None


def _unpriced_rate_summary(service_tier):
    if service_tier in ("priority", "fast"):
        return "unpriced · Fast"
    if service_tier == "ultrafast":
        return "unpriced · Ultrafast"
    if service_tier == "flex":
        return "unpriced · Flex"
    return "unpriced"


def _service_tier_from_unpriced_summary(summary):
    s = str(summary or "")
    if "Ultrafast" in s:
        return "ultrafast"
    if "Fast" in s:
        return "priority"
    if "Flex" in s:
        return "flex"
    return "standard"


def _decode_and_sanitize_catalog(raw_str):
    if not isinstance(raw_str, str) or not raw_str:
        return None
    if raw_str.startswith("gz:"):
        decoded = gzip.decompress(base64.b64decode(raw_str[3:])).decode("utf-8")
        raw_cat = json.loads(decoded)
    else:
        raw_cat = json.loads(raw_str)
    if not isinstance(raw_cat, dict):
        return None
    clean = {}
    for k, v in raw_cat.items():
        if not isinstance(k, str) or not isinstance(v, dict):
            continue
        try:
            inp = float(v.get("input"))
            out = float(v.get("output"))
            if not (inp >= 0.0 and out >= 0.0) or (inp == 0.0 and out == 0.0):
                continue
        except (TypeError, ValueError):
            continue
        clean[k] = v
    return clean


def calculate_call_cost(raw_model, in_uncached, cache_read, cache_write, out_vis, reasoning, service_tier, price_map, effective_date):
    model = normalize_model_name(raw_model)
    _, rate = lookup_price(model, price_map)
    if not rate or not isinstance(rate, dict):
        return {
            "model": model,
            "vendor": infer_vendor(model),
            "cost_usd": 0.0,
            "cache_saved_usd": 0.0,
            "unpriced": 1,
            "pricing_date": effective_date or local_date_str(int(time.time() * 1000)),
            "rate_summary": _unpriced_rate_summary(service_tier),
        }

    prompt_total = in_uncached + cache_read + cache_write
    tier = rate.get("tier") if isinstance(rate.get("tier"), dict) else None
    try:
        base_in = float(rate.get("input"))
        base_out = float(rate.get("output"))
        base_cr = float(rate.get("cacheRead") or 0.0)
        base_cw = float(rate.get("cacheWrite") or 0.0)
    except (TypeError, ValueError):
        return {
            "model": model,
            "vendor": infer_vendor(model),
            "cost_usd": 0.0,
            "cache_saved_usd": 0.0,
            "unpriced": 1,
            "pricing_date": effective_date or local_date_str(int(time.time() * 1000)),
            "rate_summary": _unpriced_rate_summary(service_tier),
        }
    use_tier = bool(tier and prompt_total > float(tier.get("threshold") or 0))
    mult = 1.0
    tier_tag = ""
    if service_tier in ("priority", "fast"):
        pm = float(rate.get("priorityMultiplier") or 1.0)
        if pm > 1.0:
            mult = pm
            tier_tag = f" · Fast {int(pm) if pm.is_integer() else pm}x"
    elif service_tier == "ultrafast":
        um = float(rate.get("ultrafastMultiplier") or 1.0)
        if um > 1.0:
            mult = um
            tier_tag = f" · Ultrafast {int(um) if um.is_integer() else um}x"
    elif service_tier == "flex":
        fm = float(rate.get("flexMultiplier") or 1.0)
        if 0.0 < fm < 1.0:
            mult = fm
            tier_tag = f" · Flex {fm}x"

    src = tier if use_tier else rate
    in_rate = float(src.get("input") if src.get("input") is not None else base_in) * mult
    out_rate = float(src.get("output") if src.get("output") is not None else base_out) * mult
    cr_rate = float(src.get("cacheRead") if src.get("cacheRead") is not None else base_cr) * mult
    cw_explicit = bool(rate.get("cacheWriteExplicit"))
    cw_base = float(src.get("cacheWrite") if src.get("cacheWrite") is not None else base_cw) if cw_explicit else float(src.get("input") if src.get("input") is not None else base_in)
    cw_rate = cw_base * mult

    bill_out = out_vis + reasoning
    cost_usd = in_uncached * in_rate + cache_read * cr_rate + cache_write * cw_rate + bill_out * out_rate
    cache_saved_usd = max(0.0, cache_read * (in_rate - cr_rate))

    def fmt_m(r):
        v = r * 1e6
        return f"${v:.3f}/M" if v < 1.0 else f"${v:.2f}/M"

    th_tag = f" (>{round(tier['threshold'] / 1000)}k)" if use_tier else ""
    rate_summary = f"{fmt_m(in_rate)} in · {fmt_m(cr_rate)} cache · {fmt_m(out_rate)} out{th_tag}{tier_tag}"
    return {
        "model": model,
        "vendor": infer_vendor(model),
        "cost_usd": cost_usd,
        "cache_saved_usd": cache_saved_usd,
        "unpriced": 0,
        "pricing_date": effective_date or local_date_str(int(time.time() * 1000)),
        "rate_summary": rate_summary,
    }


UPSERT_HUB_CALL_SQL = """
INSERT INTO calls (
  id, device, device_id, tool, model, raw_model, vendor, project, session_id, session_title,
  ts_ms, date_local, hour_local,
  input_uncached, cache_read, cache_write, output_visible, reasoning,
  cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary, hub_seq
) VALUES (
  ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?
)
ON CONFLICT(id) DO UPDATE SET
  device = excluded.device,
  device_id = CASE WHEN calls.device_id = '' AND excluded.device_id != '' THEN excluded.device_id ELSE calls.device_id END,
  model = CASE WHEN excluded.model != 'unknown' THEN excluded.model ELSE calls.model END,
  raw_model = CASE WHEN excluded.model != 'unknown' THEN excluded.raw_model ELSE calls.raw_model END,
  vendor = CASE WHEN excluded.model != 'unknown' THEN excluded.vendor ELSE calls.vendor END,
  project = CASE WHEN excluded.project != '' THEN excluded.project ELSE calls.project END,
  session_title = CASE
    WHEN ? = 1 THEN excluded.session_title
    WHEN excluded.session_title != '' THEN excluded.session_title
    ELSE calls.session_title
  END,
  ts_ms = CASE WHEN excluded.ts_ms > 0 THEN excluded.ts_ms ELSE calls.ts_ms END,
  date_local = CASE WHEN excluded.ts_ms > 0 THEN excluded.date_local ELSE calls.date_local END,
  hour_local = CASE WHEN excluded.ts_ms > 0 THEN excluded.hour_local ELSE calls.hour_local END,
  input_uncached = excluded.input_uncached,
  cache_read = excluded.cache_read,
  cache_write = excluded.cache_write,
  output_visible = excluded.output_visible,
  reasoning = excluded.reasoning,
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
  hub_seq = excluded.hub_seq
WHERE
  (calls.device_id = '' OR calls.device_id = excluded.device_id)
  AND (
    calls.device != excluded.device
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
"""


class HubStore:
    def __init__(
        self,
        db_path,
        hub_id="",
        hub_name="",
        public_url="",
        self_device_id="",
        self_device_name="",
        self_collect_enabled=True,
        config_path="",
    ):
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        resolved_device_name = self_device_name or socket.gethostname() or "hub-host"
        self.db_path = db_path
        self.config_path = os.path.abspath(config_path) if config_path else ""
        self.hub_id = hub_id or f"hub_{uuid.uuid4().hex[:12]}"
        self.hub_name = hub_name or f"{resolved_device_name} Family Hub"
        self.public_url = public_url.rstrip("/") if public_url else ""
        self.self_device_id = self_device_id or f"dev_{uuid.uuid4().hex[:16]}"
        self.self_device_name = resolved_device_name
        self.self_collect_enabled = bool(self_collect_enabled)
        self.lock = threading.RLock()
        self.collect_lock = threading.Lock()
        self.conn = sqlite3.connect(db_path, timeout=5.0, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.price_map = dict(BUILTIN_PRICES)
        self.pricing_date = local_date_str(int(time.time() * 1000))
        self._init_schema()
        self._load_pricing_from_db()

    def _init_schema(self):
        with self.lock:
            self.conn.executescript(
                """
                PRAGMA busy_timeout = 5000;
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = NORMAL;
                PRAGMA journal_size_limit = 4194304;

                CREATE TABLE IF NOT EXISTS calls (
                  id TEXT PRIMARY KEY,
                  device TEXT NOT NULL,
                  device_id TEXT NOT NULL DEFAULT '',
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
                  rate_summary TEXT NOT NULL,
                  hub_seq INTEGER NOT NULL DEFAULT 0
                );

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

                CREATE TABLE IF NOT EXISTS invites (
                  code_hash TEXT PRIMARY KEY,
                  code_preview TEXT NOT NULL,
                  label TEXT NOT NULL DEFAULT '',
                  max_uses INTEGER NOT NULL DEFAULT 5,
                  used_count INTEGER NOT NULL DEFAULT 0,
                  expires_at INTEGER,
                  created_at INTEGER NOT NULL,
                  revoked INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS hub_events (
                  seq INTEGER PRIMARY KEY,
                  event_type TEXT NOT NULL,
                  device_id TEXT NOT NULL,
                  payload_json TEXT NOT NULL DEFAULT '{}',
                  created_at INTEGER NOT NULL
                );
                """
            )

            # Safe idempotent column migrations on calls
            cols = [r[1] for r in self.conn.execute("PRAGMA table_info(calls)").fetchall()]
            if "hub_seq" not in cols:
                self.conn.execute("ALTER TABLE calls ADD COLUMN hub_seq INTEGER NOT NULL DEFAULT 0")
            if "device_id" not in cols:
                self.conn.execute("ALTER TABLE calls ADD COLUMN device_id TEXT NOT NULL DEFAULT ''")
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_hub_seq ON calls(hub_seq)")
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_device_hub ON calls(device, hub_seq)")
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_device_id_hub ON calls(device_id, hub_seq)")
            self.conn.execute("CREATE INDEX IF NOT EXISTS idx_calls_session_id ON calls(session_id)")

            # Safe migration of legacy v1 devices table -> v2 devices(device_id PRIMARY KEY, ...)
            dev_tables = [r[0] for r in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='devices'").fetchall()]
            if dev_tables:
                dcols = [r[1] for r in self.conn.execute("PRAGMA table_info(devices)").fetchall()]
                if "device_id" not in dcols:
                    self.conn.executescript(
                        """
                        ALTER TABLE devices RENAME TO devices_v1_legacy;
                        CREATE TABLE devices (
                          device_id TEXT PRIMARY KEY,
                          device_name TEXT NOT NULL,
                          os TEXT NOT NULL DEFAULT '',
                          token_hash TEXT NOT NULL DEFAULT '',
                          status TEXT NOT NULL DEFAULT 'active',
                          share_titles INTEGER NOT NULL DEFAULT 1,
                          created_at INTEGER NOT NULL DEFAULT 0,
                          last_seen_at INTEGER NOT NULL DEFAULT 0,
                          revoked_at INTEGER
                        );
                        INSERT OR IGNORE INTO devices (device_id, device_name, os, token_hash, status, share_titles, created_at, last_seen_at)
                        SELECT device, device, '', '', 'active', share_titles, last_seen_at, last_seen_at FROM devices_v1_legacy;
                        DROP TABLE devices_v1_legacy;
                        """
                    )
            else:
                self.conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS devices (
                      device_id TEXT PRIMARY KEY,
                      device_name TEXT NOT NULL,
                      os TEXT NOT NULL DEFAULT '',
                      token_hash TEXT NOT NULL DEFAULT '',
                      status TEXT NOT NULL DEFAULT 'active',
                      share_titles INTEGER NOT NULL DEFAULT 1,
                      created_at INTEGER NOT NULL DEFAULT 0,
                      last_seen_at INTEGER NOT NULL DEFAULT 0,
                      revoked_at INTEGER
                    )
                    """
                )

            # Backfill hub_seq = rowid for any seeded calls that still have hub_seq = 0
            zero_cnt = self.conn.execute("SELECT COUNT(*) FROM calls WHERE hub_seq = 0").fetchone()[0]
            if zero_cnt > 0:
                cur_seq = self._get_hub_seq_unlocked()
                if cur_seq == 0:
                    self.conn.execute("UPDATE calls SET hub_seq = rowid WHERE hub_seq = 0")
                    max_seq = self.conn.execute("SELECT COALESCE(MAX(hub_seq), 0) FROM calls").fetchone()[0]
                    self._set_meta_unlocked("hub_seq", str(int(max_seq)))

            # Register the Hub host device if self-collect is enabled
            # Preserve any existing DB device_name (authoritative across runtime renames & read-only configs)
            if self.self_collect_enabled and self.self_device_id:
                now_ms = int(time.time() * 1000)
                self.conn.execute(
                    """
                    INSERT INTO devices (device_id, device_name, os, token_hash, status, share_titles, created_at, last_seen_at)
                    VALUES (?, ?, ?, '', 'active', 1, ?, ?)
                    ON CONFLICT(device_id) DO UPDATE SET
                      device_name = CASE WHEN devices.device_name = '' THEN excluded.device_name ELSE devices.device_name END,
                      os = CASE WHEN devices.os = '' THEN excluded.os ELSE devices.os END,
                      status = 'active'
                    """,
                    (self.self_device_id, self.self_device_name, detect_os_label(), now_ms, now_ms),
                )
                row_self = self.conn.execute(
                    "SELECT device_name FROM devices WHERE device_id = ?", (self.self_device_id,)
                ).fetchone()
                if row_self and row_self["device_name"]:
                    self.self_device_name = row_self["device_name"]
            self.conn.commit()

    def _get_meta_unlocked(self, key, default=None):
        row = self.conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row[0] if row else default

    def _set_meta_unlocked(self, key, value):
        val_str = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        self.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, val_str),
        )

    def _get_hub_seq_unlocked(self):
        v = self._get_meta_unlocked("hub_seq", "0")
        try:
            return int(v)
        except Exception:
            return 0

    def _load_pricing_from_db(self):
        with self.lock:
            row = self.conn.execute(
                "SELECT effective_date, prices_json FROM pricing_snapshots ORDER BY effective_date DESC LIMIT 1"
            ).fetchone()
            if not row:
                return
            try:
                catalog = _decode_and_sanitize_catalog(row["prices_json"])
                if not catalog:
                    return
                merged = dict(BUILTIN_PRICES)
                merged.update(catalog)
                self.price_map = merged
                self.pricing_date = row["effective_date"]
            except Exception as exc:
                sys.stderr.write(f"[hub] failed to load pricing snapshot: {exc}\n")

    def save_pricing_snapshot(self, effective_date, encoded_prices_json, models_count=0, source="hub-pushed"):
        if not effective_date or not encoded_prices_json:
            return
        try:
            validated = _decode_and_sanitize_catalog(encoded_prices_json)
            if not validated:
                sys.stderr.write("[hub] ignoring malformed or empty pricing snapshot\n")
                return
        except Exception as exc:
            sys.stderr.write(f"[hub] ignoring invalid pricing snapshot: {exc}\n")
            return
        with self.lock:
            now_ms = int(time.time() * 1000)
            self.conn.execute(
                """
                INSERT INTO pricing_snapshots (effective_date, fetched_at, source, models_count, prices_json)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(effective_date) DO UPDATE SET
                  fetched_at = excluded.fetched_at,
                  source = excluded.source,
                  models_count = excluded.models_count,
                  prices_json = excluded.prices_json
                """,
                (effective_date, now_ms, source, max(int(models_count), len(validated)), encoded_prices_json),
            )
            self.conn.commit()
            self._load_pricing_from_db()
            self.backfill_unpriced_calls()

    def backfill_unpriced_calls(self):
        """Re-price ONLY this Hub host's own previously unpriced (`unpriced = 1`) calls whose model now
        resolves to a valid rate (remote clients authoritatively backfill & push their own calls).
        Bumps hub_seq per updated row so peers automatically pull the backfilled costs.
        Strictly preserves already-priced (`unpriced = 0`) historical rows."""
        if not self.self_device_id:
            return 0
        with self.lock:
            rows = self.conn.execute(
                """
                SELECT id, raw_model, model, rate_summary, input_uncached, cache_read, cache_write, output_visible, reasoning
                FROM calls
                WHERE unpriced = 1 AND model != 'unknown' AND device_id = ?
                """,
                (self.self_device_id,),
            ).fetchall()
            if not rows:
                return 0
            updates = []
            for r in rows:
                priced = calculate_call_cost(
                    r["raw_model"] or r["model"],
                    int(r["input_uncached"] or 0),
                    int(r["cache_read"] or 0),
                    int(r["cache_write"] or 0),
                    int(r["output_visible"] or 0),
                    int(r["reasoning"] or 0),
                    _service_tier_from_unpriced_summary(r["rate_summary"]),
                    self.price_map,
                    self.pricing_date,
                )
                if priced["unpriced"] == 0:
                    updates.append((r["id"], priced))
            if not updates:
                return 0

            cur = self.conn.cursor()
            changed = 0
            try:
                cur.execute("BEGIN IMMEDIATE")
                cur_seq = self._get_hub_seq_unlocked()
                for cid, priced in updates:
                    cur_seq += 1
                    cur.execute(
                        """
                        UPDATE calls
                        SET cost_usd = ?, cache_saved_usd = ?, unpriced = 0,
                            pricing_date = ?, rate_summary = ?, hub_seq = ?
                        WHERE id = ? AND unpriced = 1
                        """,
                        (
                            priced["cost_usd"],
                            priced["cache_saved_usd"],
                            priced["pricing_date"],
                            priced["rate_summary"],
                            cur_seq,
                            cid,
                        ),
                    )
                    if cur.rowcount > 0:
                        changed += 1
                    else:
                        cur_seq -= 1
                if changed > 0:
                    self._set_meta_unlocked("hub_seq", str(cur_seq))
                self.conn.commit()
            except Exception:
                try:
                    self.conn.rollback()
                except Exception:
                    pass
                raise
            if changed > 0:
                sys.stderr.write(f"[hub] backfilled pricing for {changed} previously unpriced call(s)\n")
            return changed

    # ---------- Auth, Invites, Join & Revocation ----------

    def authenticate_device_token(self, provided_token):
        if not provided_token:
            return ("missing", None)
        th = hash_secret(provided_token)
        with self.lock:
            row = self.conn.execute(
                "SELECT device_id, device_name, os, token_hash, status, share_titles FROM devices WHERE token_hash = ?",
                (th,),
            ).fetchone()
        if not row or not hmac.compare_digest(row["token_hash"], th):
            return ("invalid", None)
        if row["status"] != "active":
            return ("revoked", dict(row))
        return ("ok", dict(row))

    def create_invite(self, label="", max_uses=5, expires_in_hours=24, public_url_override=""):
        code = "tb_inv_" + secrets.token_urlsafe(18)
        code_hash = hash_secret(code)
        preview = f"{code[:11]}…{code[-4:]}"
        now_ms = int(time.time() * 1000)
        max_u = max(0, int(max_uses))
        exp_ms = (now_ms + int(expires_in_hours) * 3600 * 1000) if expires_in_hours and int(expires_in_hours) > 0 else None
        pub_url = (public_url_override or self.public_url).rstrip("/")
        with self.lock:
            self.conn.execute(
                """
                INSERT INTO invites (code_hash, code_preview, label, max_uses, used_count, expires_at, created_at, revoked)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0)
                """,
                (code_hash, preview, str(label or "")[:80], max_u, exp_ms, now_ms),
            )
            self.conn.commit()
        return {
            "ok": True,
            "codeHash": code_hash,
            "preview": preview,
            "inviteCode": code,
            "inviteUri": encode_invite_uri(pub_url, code, self.hub_name) if pub_url else code,
            "label": str(label or "")[:80],
            "maxUses": max_u,
            "usedCount": 0,
            "expiresAt": exp_ms,
            "createdAt": now_ms,
        }

    def list_invites(self):
        with self.lock:
            rows = self.conn.execute(
                "SELECT code_hash, code_preview, label, max_uses, used_count, expires_at, created_at, revoked FROM invites ORDER BY created_at DESC LIMIT 50"
            ).fetchall()
        return [
            {
                "codeHash": r["code_hash"],
                "preview": r["code_preview"],
                "label": r["label"],
                "maxUses": r["max_uses"],
                "usedCount": r["used_count"],
                "expiresAt": r["expires_at"],
                "createdAt": r["created_at"],
                "revoked": bool(r["revoked"]),
            }
            for r in rows
        ]

    def revoke_invite(self, code_hash):
        with self.lock:
            cur = self.conn.execute("UPDATE invites SET revoked = 1 WHERE code_hash = ?", (str(code_hash),))
            self.conn.commit()
            return {"ok": True, "revoked": cur.rowcount > 0}

    def join_with_invite(self, invite_code, device_id, device_name, os_name="", share_titles=True, existing_token=""):
        did = str(device_id or "").strip()
        dname = str(device_name or "").strip()[:64]
        if not DEVICE_ID_RE.match(did):
            return (400, {"ok": False, "error": "Invalid deviceId format"})
        if not dname:
            return (400, {"ok": False, "error": "deviceName is required"})
        if did == self.self_device_id:
            return (409, {"ok": False, "error": "deviceId conflicts with Hub host device"})

        code = str(invite_code or "").strip()
        if not code:
            return (400, {"ok": False, "error": "inviteCode is required"})

        ch = hash_secret(code)
        now_ms = int(time.time() * 1000)

        with self.lock:
            cur = self.conn.cursor()
            try:
                cur.execute("BEGIN")
                inv = cur.execute(
                    "SELECT code_hash, max_uses, used_count, expires_at, revoked FROM invites WHERE code_hash = ?",
                    (ch,),
                ).fetchone()
                if not inv or not hmac.compare_digest(inv["code_hash"], ch):
                    cur.execute("ROLLBACK")
                    return (403, {"ok": False, "error": "Invalid invite code"})
                if inv["revoked"]:
                    cur.execute("ROLLBACK")
                    return (403, {"ok": False, "error": "This invite code has been revoked"})
                if inv["expires_at"] and now_ms > int(inv["expires_at"]):
                    cur.execute("ROLLBACK")
                    return (403, {"ok": False, "error": "This invite code has expired"})
                if inv["max_uses"] > 0 and inv["used_count"] >= inv["max_uses"]:
                    cur.execute("ROLLBACK")
                    return (403, {"ok": False, "error": "This invite code has reached its maximum uses"})

                # Prevent hijacking an already-active device identity with only an invite code.
                # Migrated unbound rows (token_hash == '') and revoked/left devices may bind/rejoin cleanly.
                existing_dev = cur.execute(
                    "SELECT device_id, device_name, token_hash, status FROM devices WHERE device_id = ?",
                    (did,),
                ).fetchone()
                if existing_dev and existing_dev["status"] == "active" and existing_dev["token_hash"]:
                    et = str(existing_token or "").strip()
                    if not et or not hmac.compare_digest(existing_dev["token_hash"], hash_secret(et)):
                        cur.execute("ROLLBACK")
                        return (
                            409,
                            {
                                "ok": False,
                                "code": "device_already_active",
                                "error": "This device is already active on the Hub. Disconnect or revoke it before rejoining.",
                            },
                        )

                # Disambiguate display name if another active device already uses the exact same name
                dup = cur.execute(
                    "SELECT device_id FROM devices WHERE device_name = ? AND device_id != ? AND status = 'active' LIMIT 1",
                    (dname, did),
                ).fetchone()
                if dup:
                    dname = f"{dname[:55]} ({did[-4:]})"

                dev_token = "tb_dev_" + secrets.token_hex(32)
                tok_hash = hash_secret(dev_token)

                cur.execute(
                    """
                    INSERT INTO devices (device_id, device_name, os, token_hash, status, share_titles, created_at, last_seen_at, revoked_at)
                    VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL)
                    ON CONFLICT(device_id) DO UPDATE SET
                      device_name = excluded.device_name,
                      os = CASE WHEN excluded.os != '' THEN excluded.os ELSE devices.os END,
                      token_hash = excluded.token_hash,
                      status = 'active',
                      share_titles = excluded.share_titles,
                      last_seen_at = excluded.last_seen_at,
                      revoked_at = NULL
                    """,
                    (did, dname, str(os_name or "")[:32], tok_hash, 1 if share_titles else 0, now_ms, now_ms),
                )

                seq = self._get_hub_seq_unlocked()
                seq_changed = False

                # Ensure any historical calls from a rejoining device use its latest display name + broadcast rename event
                cur.execute("UPDATE calls SET device = ? WHERE device_id = ? AND device != ?", (dname, did, dname))
                renamed_calls = cur.rowcount
                if existing_dev and (existing_dev["device_name"] != dname or renamed_calls > 0):
                    seq += 1
                    seq_changed = True
                    cur.execute(
                        "INSERT INTO hub_events (seq, event_type, device_id, payload_json, created_at) VALUES (?, 'rename', ?, ?, ?)",
                        (seq, did, json.dumps({"deviceName": dname}, ensure_ascii=False), now_ms),
                    )

                # If rejoining with share_titles=False, immediately anonymize existing historical calls in same txn!
                if not share_titles:
                    old_rows = cur.execute(
                        "SELECT id FROM calls WHERE device_id = ? AND session_title != 'Private Session'",
                        (did,),
                    ).fetchall()
                    for (old_cid,) in old_rows:
                        seq += 1
                        seq_changed = True
                        cur.execute(
                            "UPDATE calls SET session_title = 'Private Session', hub_seq = ? WHERE id = ?",
                            (seq, old_cid),
                        )

                if seq_changed:
                    self._set_meta_unlocked("hub_seq", str(seq))
                cur.execute("UPDATE invites SET used_count = used_count + 1 WHERE code_hash = ?", (ch,))
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise

            return (
                200,
                {
                    "ok": True,
                    "hubId": self.hub_id,
                    "hubName": self.hub_name,
                    "deviceId": did,
                    "deviceName": dname,
                    "deviceToken": dev_token,
                    "devices": self.list_devices(),
                },
            )

    def revoke_device(self, target, purge_data=False, new_status="revoked", allow_name_lookup=False):
        target = str(target or "").strip()
        if not target:
            return {"ok": False, "error": "Missing device identifier"}
        now_ms = int(time.time() * 1000)
        with self.lock:
            row = self.conn.execute(
                "SELECT device_id, device_name FROM devices WHERE device_id = ?",
                (target,),
            ).fetchone()
            if not row and allow_name_lookup:
                matches = self.conn.execute(
                    "SELECT device_id, device_name FROM devices WHERE device_name = ?",
                    (target,),
                ).fetchall()
                if len(matches) > 1:
                    ids = ", ".join(m["device_id"] for m in matches)
                    return {
                        "ok": False,
                        "error": f"Ambiguous device name '{target}' matches multiple devices ({ids}); pass deviceId instead",
                    }
                if len(matches) == 1:
                    row = matches[0]
            if not row:
                return {"ok": False, "error": f"Device not found: {target}"}
            did = row["device_id"]
            if did == self.self_device_id and new_status == "revoked":
                return {"ok": False, "error": "Cannot revoke the Hub host's own device"}

            purged = 0
            cur = self.conn.cursor()
            try:
                cur.execute("BEGIN IMMEDIATE")
                seq = self._get_hub_seq_unlocked()
                # Keep token_hash intact so revoked clients receive deterministic 401 device_revoked!
                cur.execute(
                    "UPDATE devices SET status = ?, revoked_at = ? WHERE device_id = ?",
                    (new_status, now_ms, did),
                )
                if purge_data:
                    cinfo = cur.execute("DELETE FROM calls WHERE device_id = ?", (did,))
                    purged = cinfo.rowcount
                    seq += 1
                    cur.execute(
                        "INSERT INTO hub_events (seq, event_type, device_id, payload_json, created_at) VALUES (?, 'purge_device', ?, '{}', ?)",
                        (seq, did, now_ms),
                    )
                    self._set_meta_unlocked("hub_seq", str(seq))
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise
            return {
                "ok": True,
                "deviceId": did,
                "deviceName": row["device_name"],
                "status": new_status,
                "purgedCalls": purged,
                "hubSeq": seq,
            }

    # ---------- Sync Operations (Strictly Scoped to Authenticated device_id) ----------

    def upsert_calls(self, device_id, device_name, calls, share_titles=True, override_titles=False):
        now_ms = int(time.time() * 1000)
        did = str(device_id or "").strip()
        dname = str(device_name or did).strip()[:64]
        with self.lock:
            accepted = 0
            rejected = 0
            changed = 0
            cur = self.conn.cursor()
            try:
                cur.execute("BEGIN IMMEDIATE")
                seq = self._get_hub_seq_unlocked()
                prev_dev = cur.execute("SELECT share_titles FROM devices WHERE device_id = ?", (did,)).fetchone() if did else None
                for c in calls:
                    cid = str(c["id"])
                    tool = str(c["tool"])
                    sid = str(c["session_id"])
                    # Strictly enforce call & session ownership prefixes: refuse cross-device ID spoofing
                    if did and (not cid.startswith(f"{tool}:{did}:") or not sid.startswith(f"{did}:")):
                        rejected += 1
                        continue
                    accepted += 1
                    next_seq = seq + 1
                    title = str(c.get("session_title") or "")
                    if not share_titles:
                        title = "Private Session"
                    cur.execute(
                        UPSERT_HUB_CALL_SQL,
                        (
                            cid,
                            dname,
                            did,
                            tool,
                            str(c["model"]),
                            str(c.get("raw_model") or c["model"]),
                            str(c.get("vendor") or infer_vendor(c["model"])),
                            str(c.get("project") or ""),
                            sid,
                            title,
                            int(c["ts_ms"]),
                            str(c["date_local"]),
                            str(c["hour_local"]),
                            int(c["input_uncached"]),
                            int(c["cache_read"]),
                            int(c["cache_write"]),
                            int(c["output_visible"]),
                            int(c["reasoning"]),
                            float(c["cost_usd"]),
                            float(c.get("cache_saved_usd") or 0.0),
                            1 if c.get("unpriced") else 0,
                            str(c.get("pricing_date") or ""),
                            str(c.get("rate_summary") or "unpriced"),
                            next_seq,
                            1 if override_titles else 0,
                        ),
                    )
                    if cur.rowcount > 0:
                        seq = next_seq
                        changed += cur.rowcount
                if did:
                    if not share_titles and (prev_dev is None or int(prev_dev["share_titles"]) != 0):
                        old_rows = cur.execute(
                            "SELECT id FROM calls WHERE device_id = ? AND session_title != 'Private Session'",
                            (did,),
                        ).fetchall()
                        for (old_cid,) in old_rows:
                            seq += 1
                            cur.execute(
                                "UPDATE calls SET session_title = 'Private Session', hub_seq = ? WHERE id = ?",
                                (seq, old_cid),
                            )
                            changed += cur.rowcount
                    cur.execute(
                        """
                        INSERT INTO devices (device_id, device_name, os, token_hash, status, share_titles, created_at, last_seen_at)
                        VALUES (?, ?, '', '', 'active', ?, ?, ?)
                        ON CONFLICT(device_id) DO UPDATE SET
                          device_name = excluded.device_name,
                          last_seen_at = excluded.last_seen_at,
                          share_titles = excluded.share_titles
                        """,
                        (did, dname, 1 if share_titles else 0, now_ms, now_ms),
                    )
                self._set_meta_unlocked("hub_seq", str(seq))
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise
            return {"accepted": accepted, "rejected": rejected, "changed": changed, "hubSeq": seq}

    def update_device_privacy(self, device_id, share_titles):
        if not device_id:
            return {"changed": 0}
        now_ms = int(time.time() * 1000)
        with self.lock:
            seq = self._get_hub_seq_unlocked()
            cur = self.conn.cursor()
            changed = 0
            try:
                cur.execute("BEGIN")
                if not share_titles:
                    rows = cur.execute(
                        "SELECT id FROM calls WHERE device_id = ? AND session_title != 'Private Session'",
                        (device_id,),
                    ).fetchall()
                    for (cid,) in rows:
                        seq += 1
                        cur.execute(
                            "UPDATE calls SET session_title = 'Private Session', hub_seq = ? WHERE id = ?",
                            (seq, cid),
                        )
                        changed += cur.rowcount
                cur.execute(
                    "UPDATE devices SET share_titles = ?, last_seen_at = ? WHERE device_id = ?",
                    (1 if share_titles else 0, now_ms, device_id),
                )
                self._set_meta_unlocked("hub_seq", str(seq))
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise
            return {"changed": changed, "hubSeq": seq}

    def rename_device_by_id(self, device_id, new_name):
        did = str(device_id or "").strip()
        dname = str(new_name or "").strip()[:64]
        if not did or not dname:
            return (400, {"ok": False, "error": "Missing deviceId or newName"})
        now_ms = int(time.time() * 1000)
        with self.lock:
            cur = self.conn.cursor()
            try:
                # BEGIN IMMEDIATE acquires the SQLite write lock BEFORE reading hub_seq or checking duplicates,
                # guaranteeing strictly monotonic hub_seq even across multiple OS processes!
                cur.execute("BEGIN IMMEDIATE")
                dup = cur.execute(
                    "SELECT device_id FROM devices WHERE device_name = ? AND device_id != ? AND status = 'active' LIMIT 1",
                    (dname, did),
                ).fetchone()
                if dup:
                    cur.execute("ROLLBACK")
                    return (409, {"ok": False, "error": f'Device name "{dname}" is already in use by another family device'})

                seq = self._get_hub_seq_unlocked()
                cur.execute(
                    "UPDATE calls SET device = ? WHERE device_id = ? AND device != ?",
                    (dname, did, dname),
                )
                changed_calls = cur.rowcount
                cur.execute(
                    "UPDATE devices SET device_name = ?, last_seen_at = ? WHERE device_id = ?",
                    (dname, now_ms, did),
                )
                seq += 1
                cur.execute(
                    "INSERT INTO hub_events (seq, event_type, device_id, payload_json, created_at) VALUES (?, 'rename', ?, ?, ?)",
                    (seq, did, json.dumps({"deviceName": dname}, ensure_ascii=False), now_ms),
                )
                self._set_meta_unlocked("hub_seq", str(seq))
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise
            return (200, {"ok": True, "changed": changed_calls, "deviceId": did, "deviceName": dname, "hubSeq": seq})

    def rename_self_device(self, new_name="", hub_name=None):
        dname = str(new_name or "").strip()[:64]
        hname = str(hub_name).strip()[:64] if hub_name is not None and str(hub_name).strip() else None
        if not dname and not hname:
            return (400, {"ok": False, "error": "Missing deviceName or hubName"})

        changed_calls = 0
        seq = self._get_hub_seq_unlocked()
        with self.lock:
            if dname:
                # Ensure self device row exists even when self-collect was disabled
                now_ms = int(time.time() * 1000)
                existing_self = self.conn.execute(
                    "SELECT 1 FROM devices WHERE device_id = ?", (self.self_device_id,)
                ).fetchone()
                if existing_self:
                    st, payload = self.rename_device_by_id(self.self_device_id, dname)
                    if st != 200:
                        return (st, payload)
                    changed_calls = int(payload.get("changed", 0))
                    seq = int(payload.get("hubSeq", seq))
                else:
                    dup = self.conn.execute(
                        "SELECT device_id FROM devices WHERE device_name = ? AND device_id != ? AND status = 'active' LIMIT 1",
                        (dname, self.self_device_id),
                    ).fetchone()
                    if dup:
                        return (409, {"ok": False, "error": f'Device name "{dname}" is already in use by another family device'})
                self.self_device_name = dname
            if hname:
                self.hub_name = hname

            if self.config_path and os.path.exists(self.config_path):
                patch = {"selfDeviceName": self.self_device_name, "hubName": self.hub_name}
                try:
                    save_hub_config_fields(self.config_path, patch)
                except Exception as exc:
                    # DB is already committed & authoritative on restart; log warning instead of returning 500
                    sys.stderr.write(f"[hub] warning: failed to update {self.config_path}: {exc}\n")

            return (
                200,
                {
                    "ok": True,
                    "deviceId": self.self_device_id,
                    "deviceName": self.self_device_name,
                    "hubName": self.hub_name,
                    "changed": changed_calls,
                    "hubSeq": seq,
                },
            )

    def pull_calls(self, after_seq=0, exclude_device_id="", limit=1500):
        limit = max(1, min(3000, int(limit)))
        with self.lock:
            latest_seq = self._get_hub_seq_unlocked()
            if exclude_device_id:
                rows = self.conn.execute(
                    """
                    SELECT id, device, device_id, tool, model, raw_model, vendor, project, session_id, session_title,
                           ts_ms, date_local, hour_local,
                           input_uncached, cache_read, cache_write, output_visible, reasoning,
                           cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary, hub_seq
                    FROM calls
                    WHERE hub_seq > ? AND device_id != '' AND device_id != ?
                    ORDER BY hub_seq ASC
                    LIMIT ?
                    """,
                    (int(after_seq), exclude_device_id, limit + 1),
                ).fetchall()
            else:
                rows = self.conn.execute(
                    """
                    SELECT id, device, device_id, tool, model, raw_model, vendor, project, session_id, session_title,
                           ts_ms, date_local, hour_local,
                           input_uncached, cache_read, cache_write, output_visible, reasoning,
                           cost_usd, cache_saved_usd, unpriced, pricing_date, rate_summary, hub_seq
                    FROM calls
                    WHERE hub_seq > ? AND device_id != ''
                    ORDER BY hub_seq ASC
                    LIMIT ?
                    """,
                    (int(after_seq), limit + 1),
                ).fetchall()

            has_more = len(rows) > limit
            batch = rows[:limit]
            out_rows = [dict(r) for r in batch]
            next_seq = out_rows[-1]["hub_seq"] if out_rows else max(int(after_seq), latest_seq)
            if not has_more:
                next_seq = max(next_seq, latest_seq)

            # Strictly bound hub_events to the current page's sequence range
            ev_rows = self.conn.execute(
                """
                SELECT seq, event_type, device_id, payload_json
                FROM hub_events
                WHERE seq > ? AND seq <= ?
                ORDER BY seq ASC
                """,
                (int(after_seq), int(next_seq)),
            ).fetchall()
            events = []
            for r in ev_rows:
                if r["device_id"] == exclude_device_id:
                    continue
                try:
                    payload = json.loads(r["payload_json"])
                except Exception:
                    payload = {}
                events.append(
                    {
                        "seq": r["seq"],
                        "type": r["event_type"],
                        "deviceId": r["device_id"],
                        "payload": payload,
                    }
                )

            return {
                "ok": True,
                "hubId": self.hub_id,
                "hubName": self.hub_name,
                "rows": out_rows,
                "events": events,
                "nextSeq": next_seq,
                "latestSeq": latest_seq,
                "hasMore": has_more,
                "devices": self.list_devices() if not has_more else [],
            }

    def list_devices(self):
        with self.lock:
            counts = {
                r[0]: r[1]
                for r in self.conn.execute("SELECT device_id, COUNT(*) FROM calls WHERE device_id != '' GROUP BY device_id").fetchall()
            }
            rows = self.conn.execute(
                "SELECT device_id, device_name, os, status, share_titles, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at ASC, device_name ASC"
            ).fetchall()
            out = []
            for r in rows:
                did = r["device_id"]
                out.append(
                    {
                        "deviceId": did,
                        "device": r["device_name"],
                        "deviceName": r["device_name"],
                        "os": r["os"],
                        "status": r["status"],
                        "calls": counts.get(did, 0),
                        "shareTitles": bool(r["share_titles"]),
                        "createdAt": r["created_at"],
                        "lastSeenAt": r["last_seen_at"],
                        "revokedAt": r["revoked_at"],
                    }
                )
            return out

    def get_status(self):
        with self.lock:
            total_calls = self.conn.execute("SELECT COUNT(*) FROM calls").fetchone()[0]
            self_row = self.conn.execute(
                "SELECT device_name FROM devices WHERE device_id = ?", (self.self_device_id,)
            ).fetchone()
            if self_row and self_row["device_name"]:
                self.self_device_name = self_row["device_name"]
            return {
                "ok": True,
                "service": "tokenboard-hub",
                "version": "2.0.0",
                "hubId": self.hub_id,
                "hubName": self.hub_name,
                "hubDevice": self.self_device_name,
                "selfDeviceId": self.self_device_id,
                "publicUrl": self.public_url,
                "selfCollectEnabled": self.self_collect_enabled,
                "hubSeq": self._get_hub_seq_unlocked(),
                "totalCalls": total_calls,
                "pricingDate": self.pricing_date,
                "devices": self.list_devices(),
                "lastSelfSync": json.loads(self._get_meta_unlocked("last_self_sync", "null")),
            }

    def get_admin_overview(self):
        st = self.get_status()
        st["invites"] = self.list_invites()
        return st

    def migrate_legacy_device(self, legacy_name, device_id, os_name=""):
        if not legacy_name or not device_id or legacy_name == device_id:
            return {"callsMigrated": 0, "filesMigrated": 0}
        now_ms = int(time.time() * 1000)
        with self.lock:
            cur = self.conn.cursor()
            cur.execute("BEGIN")
            try:
                rows = cur.execute(
                    "SELECT id, tool, session_id, unpriced, pricing_date, rate_summary FROM calls WHERE device = ? AND (device_id = '' OR device_id = ?)",
                    (legacy_name, legacy_name),
                ).fetchall()
                calls_migrated = 0
                for r in rows:
                    cid = r["id"]
                    tool = r["tool"]
                    sid = r["session_id"]
                    id_prefix = f"{tool}:{legacy_name}:"
                    new_id = f"{tool}:{device_id}:{cid[len(id_prefix):]}" if cid.startswith(id_prefix) else cid
                    sid_prefix = f"{legacy_name}:"
                    new_sid = f"{device_id}:{sid[len(sid_prefix):]}" if sid.startswith(sid_prefix) else sid
                    if new_id != cid:
                        existing = cur.execute(
                            "SELECT id, unpriced, pricing_date, rate_summary FROM calls WHERE id = ?", (new_id,)
                        ).fetchone()
                        if existing:
                            r_tiered = any(t in (r["rate_summary"] or "") for t in ("Fast ", "Ultrafast ", "Flex "))
                            e_tiered = any(t in (existing["rate_summary"] or "") for t in ("Fast ", "Ultrafast ", "Flex "))
                            src_better = (
                                (r["unpriced"] == 0 and existing["unpriced"] == 1)
                                or (r["unpriced"] == existing["unpriced"] and r["pricing_date"] < existing["pricing_date"])
                                or (r["unpriced"] == existing["unpriced"] and r["pricing_date"] == existing["pricing_date"] and r_tiered and not e_tiered)
                            )
                            if src_better:
                                cur.execute("DELETE FROM calls WHERE id = ?", (new_id,))
                                cur.execute(
                                    "UPDATE calls SET id = ?, device_id = ?, session_id = ? WHERE id = ?",
                                    (new_id, device_id, new_sid, cid),
                                )
                            else:
                                cur.execute("DELETE FROM calls WHERE id = ?", (cid,))
                            calls_migrated += 1
                            continue
                    cur.execute(
                        "UPDATE calls SET id = ?, device_id = ?, session_id = ? WHERE id = ?",
                        (new_id, device_id, new_sid, cid),
                    )
                    calls_migrated += 1

                f_rows = cur.execute("SELECT file_key FROM sync_files WHERE device = ?", (legacy_name,)).fetchall()
                f_prefix = f"{legacy_name}:"
                files_migrated = 0
                for fr in f_rows:
                    fk = fr["file_key"]
                    new_fk = f"{device_id}:{fk[len(f_prefix):]}" if fk.startswith(f_prefix) else fk
                    if new_fk != fk and cur.execute("SELECT 1 FROM sync_files WHERE file_key = ?", (new_fk,)).fetchone():
                        cur.execute("DELETE FROM sync_files WHERE file_key = ?", (fk,))
                    else:
                        cur.execute("UPDATE sync_files SET file_key = ?, device = ? WHERE file_key = ?", (new_fk, device_id, fk))
                    files_migrated += 1

                # Replace legacy devices row if it used legacy_name as device_id
                cur.execute("DELETE FROM devices WHERE device_id = ?", (legacy_name,))
                initial_status = "active" if device_id == self.self_device_id else "pending"
                cur.execute(
                    """
                    INSERT INTO devices (device_id, device_name, os, token_hash, status, share_titles, created_at, last_seen_at)
                    VALUES (?, ?, ?, '', ?, 1, ?, ?)
                    ON CONFLICT(device_id) DO UPDATE SET
                      device_name = excluded.device_name,
                      os = CASE WHEN excluded.os != '' THEN excluded.os ELSE devices.os END
                    """,
                    (device_id, legacy_name, os_name, initial_status, now_ms, now_ms),
                )
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise
            return {"callsMigrated": calls_migrated, "filesMigrated": files_migrated}

    def run_self_collect(self, force_full=False):
        if remote_collect is None:
            return {"ok": False, "error": "remote_collect.py not found next to hub.py"}
        if not self.collect_lock.acquire(blocking=False):
            return {"ok": True, "skipped": True, "reason": "self-collect already in progress"}
        try:
            return self._run_self_collect_locked(force_full=force_full)
        finally:
            self.collect_lock.release()

    def _run_self_collect_locked(self, force_full=False):
        started_ms = int(time.time() * 1000)
        did = self.self_device_id
        dname = self.self_device_name
        # Safety migration gate: auto-migrate any legacy name-keyed host rows BEFORE self-collect so host never double-counts!
        if dname and did and dname != did:
            with self.lock:
                has_legacy = self.conn.execute(
                    "SELECT 1 FROM calls WHERE device = ? AND (device_id = '' OR device_id = ?) LIMIT 1",
                    (dname, dname),
                ).fetchone() or self.conn.execute(
                    "SELECT 1 FROM sync_files WHERE device = ? LIMIT 1",
                    (dname,),
                ).fetchone()
            if has_legacy:
                self.migrate_legacy_device(dname, did, os_name=platform.system() or "Linux")
        with self.lock:
            state_map = {
                r["file_key"]: [r["mtime_ms"], r["size"]]
                for r in self.conn.execute(
                    "SELECT file_key, mtime_ms, size FROM sync_files WHERE device = ?", (did,)
                ).fetchall()
            }
            price_map = dict(self.price_map)
            pricing_date = self.pricing_date
            dev_row = self.conn.execute("SELECT device_name, share_titles FROM devices WHERE device_id = ?", (did,)).fetchone()
            if dev_row and dev_row["device_name"]:
                dname = dev_row["device_name"]
                self.self_device_name = dname
            share_titles = bool(dev_row["share_titles"]) if dev_row else True

        ag_calls, ag_synced, ag_enum, ag_titles = remote_collect.collect_antigravity(dname, state_map, force_full, device_id=did)
        cx_calls, cx_synced, cx_enum, cx_titles = remote_collect.collect_codex(dname, state_map, force_full, device_id=did)
        dsh_calls, dsh_synced, dsh_enum = remote_collect.collect_dsh(dname, state_map, force_full, device_id=did)

        hydrated = []
        for c in ag_calls + cx_calls + dsh_calls:
            p = calculate_call_cost(
                c.get("raw_model"),
                c["input_uncached"],
                c["cache_read"],
                c["cache_write"],
                c["output_visible"],
                c["reasoning"],
                c.get("service_tier") or "standard",
                price_map,
                pricing_date,
            )
            ts_ms = int(c["ts_ms"])
            hydrated.append(
                {
                    **c,
                    "model": p["model"],
                    "vendor": p["vendor"],
                    "date_local": local_date_str(ts_ms),
                    "hour_local": local_hour_str(ts_ms),
                    "cost_usd": p["cost_usd"],
                    "cache_saved_usd": p["cache_saved_usd"],
                    "unpriced": p["unpriced"],
                    "pricing_date": p["pricing_date"],
                    "rate_summary": p["rate_summary"],
                }
            )

        # Re-read authoritative self device name under self.lock so a concurrent runtime rename is NEVER reversed!
        with self.lock:
            cur_dev = self.conn.execute(
                "SELECT device_name, share_titles FROM devices WHERE device_id = ?", (did,)
            ).fetchone()
            if cur_dev and cur_dev["device_name"]:
                dname = cur_dev["device_name"]
                self.self_device_name = dname
            if cur_dev is not None:
                share_titles = bool(cur_dev["share_titles"])
            for row in hydrated:
                row["device"] = dname
            res = self.upsert_calls(did, dname, hydrated, share_titles=share_titles, override_titles=False)

        now_ms = int(time.time() * 1000)
        with self.lock:
            cur = self.conn.cursor()
            try:
                cur.execute("BEGIN")
                for e in ag_synced + cx_synced + dsh_synced:
                    cur.execute(
                        """
                        INSERT INTO sync_files (file_key, device, tool, mtime_ms, size, synced_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                        ON CONFLICT(file_key) DO UPDATE SET
                          mtime_ms = excluded.mtime_ms,
                          size = excluded.size,
                          synced_at = excluded.synced_at
                        """,
                        (e["file_key"], e["device"], e["tool"], e["mtime_ms"], e["size"], now_ms),
                    )
                for tool_name, active_keys in (("antigravity", ag_enum), ("codex", cx_enum), ("dsh", dsh_enum)):
                    active_set = set(active_keys)
                    existing = [
                        r[0]
                        for r in cur.execute(
                            "SELECT file_key FROM sync_files WHERE device = ? AND tool = ?", (did, tool_name)
                        ).fetchall()
                    ]
                    for fk in existing:
                        if fk not in active_set:
                            cur.execute("DELETE FROM sync_files WHERE file_key = ?", (fk,))

                if share_titles:
                    seq = self._get_hub_seq_unlocked()
                    for sid, new_title in ag_titles + cx_titles:
                        if not new_title:
                            continue
                        changed_rows = cur.execute(
                            "SELECT id FROM calls WHERE session_id = ? AND device_id = ? AND session_title != ?",
                            (sid, did, new_title),
                        ).fetchall()
                        for (cid,) in changed_rows:
                            seq += 1
                            cur.execute(
                                "UPDATE calls SET session_title = ?, hub_seq = ? WHERE id = ?",
                                (new_title, seq, cid),
                            )
                    self._set_meta_unlocked("hub_seq", str(seq))

                summary = {
                    "ok": True,
                    "device": dname,
                    "deviceId": did,
                    "startedAt": started_ms,
                    "finishedAt": now_ms,
                    "durationMs": now_ms - started_ms,
                    "submitted": len(hydrated),
                    "changed": res["changed"],
                    "scannedFiles": len(ag_synced) + len(cx_synced) + len(dsh_synced),
                }
                self._set_meta_unlocked("last_self_sync", summary)
                cur.execute("COMMIT")
            except Exception:
                cur.execute("ROLLBACK")
                raise
        return summary

    def close(self):
        with self.lock:
            try:
                self.conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except Exception:
                pass
            try:
                self.conn.close()
            except Exception:
                pass


def make_handler(store, admin_token):
    admin_html_path = os.path.join(SCRIPT_DIR, "hub_admin.html")

    class HubHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            pass

        def _send_bytes(self, status, raw, content_type):
            headers = {"Content-Type": content_type, "Cache-Control": "no-store", "Content-Length": str(len(raw))}
            self.send_response(status)
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _send_json(self, status, data):
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            accept_enc = self.headers.get("Accept-Encoding", "")
            headers = {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}
            if "gzip" in accept_enc and len(raw) > 512:
                raw = gzip.compress(raw, compresslevel=6)
                headers["Content-Encoding"] = "gzip"
            headers["Content-Length"] = str(len(raw))
            self.send_response(status)
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(raw)

        def _bearer(self):
            hdr = self.headers.get("Authorization", "")
            if not hdr.startswith("Bearer "):
                return ""
            return hdr[7:].strip()

        def _require_admin(self):
            tok = self._bearer()
            if not tok:
                self._send_json(401, {"ok": False, "error": "Missing Admin Bearer token"})
                return False
            if not admin_token or not hmac.compare_digest(tok, admin_token):
                self._send_json(403, {"ok": False, "error": "Invalid Admin token"})
                return False
            return True

        def _require_device(self):
            tok = self._bearer()
            if not tok:
                self._send_json(401, {"ok": False, "code": "missing_token", "error": "Missing device Bearer token"})
                return None
            state, dev = store.authenticate_device_token(tok)
            if state == "ok":
                return dev
            if state == "revoked":
                self._send_json(
                    401,
                    {
                        "ok": False,
                        "code": "device_revoked",
                        "error": "This device was disconnected by the Hub administrator",
                    },
                )
                return None
            self._send_json(403, {"ok": False, "code": "invalid_token", "error": "Invalid device token"})
            return None

        def setup(self):
            super().setup()
            try:
                self.connection.settimeout(30.0)
            except Exception:
                pass

        def _read_json_body(self, max_raw_bytes=32 * 1024 * 1024, max_decompressed_bytes=64 * 1024 * 1024):
            cl = int(self.headers.get("Content-Length", "0"))
            if cl <= 0:
                return {}
            if cl > max_raw_bytes:
                raise ValueError(f"Payload too large (>{max_raw_bytes} bytes)")
            raw = self.rfile.read(cl)
            if self.headers.get("Content-Encoding", "").lower() == "gzip":
                dobj = zlib.decompressobj(16 + zlib.MAX_WBITS)
                raw = dobj.decompress(raw, max_decompressed_bytes + 1)
                if len(raw) > max_decompressed_bytes or dobj.unconsumed_tail:
                    raise ValueError(f"Decompressed payload too large (>{max_decompressed_bytes} bytes)")
            return json.loads(raw.decode("utf-8"))

        def do_GET(self):
            try:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path in ("/", "/admin"):
                    if os.path.exists(admin_html_path):
                        with open(admin_html_path, "rb") as fp:
                            return self._send_bytes(200, fp.read(), "text/html; charset=utf-8")
                    return self._send_bytes(200, b"<h1>TokenBoard Hub Running</h1>", "text/html; charset=utf-8")

                if parsed.path == "/api/health":
                    return self._send_json(
                        200,
                        {
                            "ok": True,
                            "service": "tokenboard-hub",
                            "version": "2.0.0",
                            "hubId": store.hub_id,
                            "hubName": store.hub_name,
                        },
                    )

                if parsed.path == "/api/admin/overview":
                    if not self._require_admin():
                        return
                    return self._send_json(200, store.get_admin_overview())

                if parsed.path == "/api/cluster/status":
                    dev = self._require_device()
                    if not dev:
                        return
                    return self._send_json(200, store.get_status())

                if parsed.path == "/api/cluster/pull":
                    dev = self._require_device()
                    if not dev:
                        return
                    qs = urllib.parse.parse_qs(parsed.query)
                    after_seq = int((qs.get("after_seq") or ["0"])[0])
                    limit = int((qs.get("limit") or ["1500"])[0])
                    return self._send_json(200, store.pull_calls(after_seq, dev["device_id"], limit))

                return self._send_json(404, {"ok": False, "error": "Not found"})
            except Exception as exc:
                sys.stderr.write(f"[hub] GET error: {exc}\n")
                self._send_json(500, {"ok": False, "error": str(exc)})

        def do_DELETE(self):
            try:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path.startswith("/api/admin/invites/"):
                    if not self._require_admin():
                        return
                    code_hash = urllib.parse.unquote(parsed.path[len("/api/admin/invites/"):])
                    return self._send_json(200, store.revoke_invite(code_hash))
                return self._send_json(404, {"ok": False, "error": "Not found"})
            except Exception as exc:
                sys.stderr.write(f"[hub] DELETE error: {exc}\n")
                self._send_json(500, {"ok": False, "error": str(exc)})

        def do_POST(self):
            try:
                parsed = urllib.parse.urlparse(self.path)

                # Public onboarding: Invite Code -> Per-Device Token (strictly capped to 16KB body)
                if parsed.path == "/api/cluster/join":
                    body = self._read_json_body(max_raw_bytes=16384, max_decompressed_bytes=32768)
                    st, payload = store.join_with_invite(
                        invite_code=body.get("inviteCode") or "",
                        device_id=body.get("deviceId") or "",
                        device_name=body.get("deviceName") or "",
                        os_name=body.get("os") or "",
                        share_titles=bool(body.get("shareTitles", True)),
                        existing_token=self._bearer(),
                    )
                    return self._send_json(st, payload)

                # Admin endpoints — authenticate BEFORE reading/decompressing request body!
                if parsed.path.startswith("/api/admin/"):
                    if not self._require_admin():
                        return
                    body = self._read_json_body(max_raw_bytes=65536, max_decompressed_bytes=131072)
                    if parsed.path == "/api/admin/invites":
                        host_hdr = self.headers.get("Host", "")
                        pub_url = store.public_url or (f"http://{host_hdr}" if host_hdr else "")
                        res = store.create_invite(
                            label=body.get("label") or "",
                            max_uses=body.get("maxUses", 5),
                            expires_in_hours=body.get("expiresInHours", 24),
                            public_url_override=pub_url,
                        )
                        return self._send_json(200, res)
                    if parsed.path.startswith("/api/admin/devices/") and parsed.path.endswith("/revoke"):
                        raw_id = parsed.path[len("/api/admin/devices/") : -len("/revoke")]
                        did = urllib.parse.unquote(raw_id)
                        res = store.revoke_device(
                            did,
                            purge_data=bool(body.get("purgeData", False)),
                            new_status="revoked",
                            allow_name_lookup=False,
                        )
                        return self._send_json(200 if res.get("ok") else 400, res)
                    if parsed.path == "/api/admin/rename-self":
                        st, payload = store.rename_self_device(
                            new_name=body.get("deviceName") or body.get("newDevice") or "",
                            hub_name=body.get("hubName"),
                        )
                        return self._send_json(st, payload)
                    if parsed.path == "/api/admin/self-sync":
                        if not store.self_collect_enabled:
                            return self._send_json(403, {"ok": False, "error": "Self-collection is disabled on this Hub"})
                        res = store.run_self_collect(force_full=bool(body.get("forceFull", False)))
                        return self._send_json(200, {"ok": True, **res})
                    return self._send_json(404, {"ok": False, "error": "Not found"})

                # Device-authenticated cluster endpoints — authenticate BEFORE reading/decompressing body!
                dev = self._require_device()
                if not dev:
                    return
                body = self._read_json_body()

                if parsed.path == "/api/cluster/push":
                    calls = body.get("calls") or []
                    share_titles = bool(body.get("shareTitles", True))
                    override_titles = bool(body.get("overrideTitles", False))
                    if body.get("pricingEncoded") and body.get("pricingDate"):
                        store.save_pricing_snapshot(
                            body["pricingDate"],
                            body["pricingEncoded"],
                            body.get("pricingModelsCount", 0),
                            source="client-pushed",
                        )
                    res = store.upsert_calls(
                        dev["device_id"],
                        dev["device_name"],
                        calls,
                        share_titles=share_titles,
                        override_titles=override_titles,
                    )
                    return self._send_json(200, {"ok": True, **res})

                if parsed.path == "/api/cluster/privacy":
                    share_titles = bool(body.get("shareTitles", True))
                    res = store.update_device_privacy(dev["device_id"], share_titles)
                    return self._send_json(200, {"ok": True, **res})

                if parsed.path == "/api/cluster/rename-device":
                    st, payload = store.rename_device_by_id(dev["device_id"], str(body.get("newDevice") or body.get("deviceName") or ""))
                    return self._send_json(st, payload)

                if parsed.path == "/api/cluster/leave":
                    res = store.revoke_device(
                        dev["device_id"],
                        purge_data=bool(body.get("purgeHubData", False)),
                        new_status="left",
                        allow_name_lookup=False,
                    )
                    return self._send_json(200 if res.get("ok") else 400, res)

                return self._send_json(404, {"ok": False, "error": "Not found"})
            except Exception as exc:
                sys.stderr.write(f"[hub] POST error: {exc}\n")
                self._send_json(500, {"ok": False, "error": str(exc)})

    return HubHandler


def save_hub_config_fields(cfg_path, patch):
    with open(cfg_path, "r", encoding="utf-8") as fp:
        cfg = json.load(fp)
    cfg.update(patch)
    tmp = f"{cfg_path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fp:
        json.dump(cfg, fp, indent=2, ensure_ascii=False)
        fp.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, cfg_path)
    return cfg


def load_or_upgrade_hub_config(cfg_path):
    with open(cfg_path, "r", encoding="utf-8") as fp:
        cfg = json.load(fp)
    dirty = False
    if not cfg.get("hubId"):
        cfg["hubId"] = f"hub_{uuid.uuid4().hex[:12]}"
        dirty = True
    if not cfg.get("selfDeviceId"):
        cfg["selfDeviceId"] = f"dev_{uuid.uuid4().hex[:16]}"
        dirty = True
    if not cfg.get("selfDeviceName"):
        cfg["selfDeviceName"] = socket.gethostname()
        dirty = True
    if not cfg.get("hubName"):
        cfg["hubName"] = f"{cfg['selfDeviceName']} Family Hub"
        dirty = True
    if not cfg.get("adminToken"):
        # Always generate a dedicated adminToken; NEVER promote a legacy shared v1 client token!
        cfg["adminToken"] = f"tb_adm_{secrets.token_hex(24)}"
        dirty = True
    if "token" in cfg:
        cfg.pop("token", None)
        dirty = True
    if dirty:
        tmp = f"{cfg_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(cfg, fp, indent=2)
            fp.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, cfg_path)
    return cfg


def build_store_from_config(cfg_path):
    cfg = load_or_upgrade_hub_config(cfg_path)
    bind_host = cfg.get("bindHost", "127.0.0.1")
    port = int(cfg.get("port", 4850))
    public_url = str(cfg.get("publicUrl") or f"http://{bind_host}:{port}").rstrip("/")
    db_path = cfg.get("dbPath") or os.path.join(os.path.dirname(os.path.abspath(cfg_path)), "hub.sqlite")
    store = HubStore(
        db_path,
        hub_id=cfg["hubId"],
        hub_name=cfg["hubName"],
        public_url=public_url,
        self_device_id=cfg["selfDeviceId"],
        self_device_name=cfg["selfDeviceName"],
        self_collect_enabled=bool(cfg.get("selfCollectEnabled", True)),
        config_path=cfg_path,
    )
    return cfg, store


def main():
    parser = argparse.ArgumentParser(description="TokenBoard Tailscale Family Hub v2.0")
    parser.add_argument("--config", required=True, help="Path to hub_config.json")
    sub = parser.add_subparsers(dest="cmd")

    p_init = sub.add_parser("init", help="Initialize a new hub_config.json")
    p_init.add_argument("--host", required=True, help="Tailscale IPv4 bind host (e.g. 100.x.y.z)")
    p_init.add_argument("--port", type=int, default=4850)
    p_init.add_argument("--name", default="")
    p_init.add_argument("--device-name", default="")
    p_init.add_argument("--no-self-collect", action="store_true")

    p_inv = sub.add_parser("invite", help="Generate a one-click tb-invite:// string")
    p_inv.add_argument("--label", default="")
    p_inv.add_argument("--uses", type=int, default=5)
    p_inv.add_argument("--hours", type=int, default=24)

    sub.add_parser("devices", help="List registered devices")

    p_rev = sub.add_parser("revoke", help="Disconnect/revoke a device by ID or name")
    p_rev.add_argument("target", help="deviceId or deviceName")
    p_rev.add_argument("--purge", action="store_true", help="Also delete all Hub records for this device")

    p_mig = sub.add_parser("migrate-device", help="Migrate legacy name-keyed rows to immutable deviceId")
    p_mig.add_argument("legacy_name")
    p_mig.add_argument("device_id")
    p_mig.add_argument("--os", default="")

    p_ren = sub.add_parser("rename-device", help="Rename the Hub host's display name (syncs automatically to all clients)")
    p_ren.add_argument("new_name", help="New display name for this Hub host in TokenBoard")
    p_ren.add_argument("--hub-name", default=None, help="Optional: also rename the Family Hub display title")

    args = parser.parse_args()

    if args.cmd == "init":
        cfg_dir = os.path.dirname(os.path.abspath(args.config))
        os.makedirs(cfg_dir, exist_ok=True)
        dname = args.device_name or socket.gethostname()
        cfg = {
            "hubId": f"hub_{uuid.uuid4().hex[:12]}",
            "hubName": args.name or f"{dname} Family Hub",
            "bindHost": args.host,
            "port": args.port,
            "publicUrl": f"http://{args.host}:{args.port}",
            "adminToken": f"tb_adm_{secrets.token_hex(24)}",
            "selfDeviceId": f"dev_{uuid.uuid4().hex[:16]}",
            "selfDeviceName": dname,
            "selfCollectEnabled": not args.no_self_collect,
            "selfCollectIntervalSec": 300,
            "dbPath": os.path.join(cfg_dir, "hub.sqlite"),
        }
        with open(args.config, "w", encoding="utf-8") as fp:
            json.dump(cfg, fp, indent=2)
            fp.write("\n")
        os.chmod(args.config, 0o600)
        print(f"Initialized {args.config} (chmod 600)")
        print(f"Admin UI:    http://{args.host}:{args.port}/admin")
        print(f"Admin Token: stored securely in {args.config} (adminToken field)")
        return

    cfg, store = build_store_from_config(args.config)

    if args.cmd == "invite":
        res = store.create_invite(label=args.label, max_uses=args.uses, expires_in_hours=args.hours)
        store.close()
        print(res["inviteUri"])
        return

    if args.cmd == "devices":
        devs = store.list_devices()
        store.close()
        print(json.dumps(devs, indent=2, ensure_ascii=False))
        return

    if args.cmd == "revoke":
        res = store.revoke_device(args.target, purge_data=args.purge, new_status="revoked", allow_name_lookup=True)
        store.close()
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return

    if args.cmd == "migrate-device":
        res = store.migrate_legacy_device(args.legacy_name, args.device_id, os_name=args.os)
        store.close()
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return

    if args.cmd == "rename-device":
        # Prefer calling the live running Hub daemon so in-memory state updates immediately without restart;
        # fall back seamlessly to direct offline DB + config update if the daemon is stopped.
        bind_host = cfg.get("bindHost", "127.0.0.1")
        port = int(cfg.get("port", 4850))
        admin_tok = str(cfg.get("adminToken") or "").strip()
        req_body = {"deviceName": args.new_name}
        if args.hub_name is not None:
            req_body["hubName"] = args.hub_name
        live_done = False
        if admin_tok:
            # Never route localhost/Tailscale admin Bearer tokens through HTTP_PROXY/system proxies!
            direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            req = urllib.request.Request(
                f"http://{bind_host}:{port}/api/admin/rename-self",
                data=json.dumps(req_body, ensure_ascii=False).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {admin_tok}",
                },
                method="POST",
            )
            try:
                with direct_opener.open(req, timeout=3.0) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                store.close()
                print(json.dumps(payload, indent=2, ensure_ascii=False))
                return
            except urllib.error.HTTPError as exc:
                raw_err = exc.read().decode("utf-8", errors="replace")
                store.close()
                print(raw_err or json.dumps({"ok": False, "error": f"HTTP {exc.code}"}))
                sys.exit(1)
            except urllib.error.URLError as exc:
                # Only fall back to direct offline DB write when the daemon is genuinely unreachable (connection refused)
                reason = exc.reason
                if not isinstance(reason, ConnectionRefusedError):
                    store.close()
                    print(json.dumps({"ok": False, "error": f"Live Hub request failed ({reason}); refusing unsafe offline write"}))
                    sys.exit(1)
                live_done = False
        if not live_done:
            st, payload = store.rename_self_device(args.new_name, hub_name=args.hub_name)
            store.close()
            print(json.dumps(payload, indent=2, ensure_ascii=False))
            if st != 200:
                sys.exit(1)
        return

    # Default: run HTTP server
    # Backfill any previously unpriced Hub-host calls once on daemon startup (never during CLI subcommands)
    try:
        store.backfill_unpriced_calls()
    except Exception as exc:
        sys.stderr.write(f"[hub] startup backfill error: {exc}\n")

    bind_host = cfg.get("bindHost", "127.0.0.1")
    port = int(cfg.get("port", 4850))
    admin_token = str(cfg.get("adminToken") or "").strip()
    collect_enabled = bool(cfg.get("selfCollectEnabled", True))
    interval_sec = max(30, int(cfg.get("selfCollectIntervalSec", 300)))
    stop_event = threading.Event()

    def self_collect_loop():
        while not stop_event.is_set():
            try:
                res = store.run_self_collect(force_full=False)
                if res.get("changed", 0) > 0:
                    sys.stdout.write(f"[hub] self-sync {store.self_device_name}: +{res['changed']} calls ({res['durationMs']}ms)\n")
                    sys.stdout.flush()
            except Exception as exc:
                sys.stderr.write(f"[hub] self-sync error: {exc}\n")
                sys.stderr.flush()
            stop_event.wait(interval_sec)

    if collect_enabled:
        t = threading.Thread(target=self_collect_loop, daemon=True)
        t.start()

    httpd = ThreadingHTTPServer((bind_host, port), make_handler(store, admin_token))
    httpd.daemon_threads = True

    def handle_sig(_signum, _frame):
        stop_event.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_sig)
    signal.signal(signal.SIGINT, handle_sig)

    sys.stdout.write(
        f"[hub] TokenBoard Family Hub v2.0 listening on http://{bind_host}:{port} "
        f"(hub={store.hub_name}, device={store.self_device_name}, admin=http://{bind_host}:{port}/admin)\n"
    )
    sys.stdout.flush()
    try:
        httpd.serve_forever(poll_interval=0.5)
    finally:
        stop_event.set()
        store.close()


if __name__ == "__main__":
    main()
