import base64
import gzip
import json
import os
import re
import sqlite3
import subprocess
import sys
from datetime import datetime
from urllib.parse import unquote, urlparse

# Self-contained stdlib-only collector for remote Linux hosts (Python 3.8+).
# Reads Antigravity SQLite (.db) and Codex JSONL (.jsonl) strictly read-only.

PLACEHOLDER_MODELS = {
    "MODEL_PLACEHOLDER_M16": "gemini-3.1-pro-high",
    "MODEL_PLACEHOLDER_M37": "gemini-3.1-pro-high",
    "MODEL_PLACEHOLDER_M36": "gemini-3.1-pro-low",
    "MODEL_PLACEHOLDER_M84": "gemini-3.5-flash-high",
    "MODEL_PLACEHOLDER_M18": "gemini-3-flash",
    "MODEL_PLACEHOLDER_M318": "gemini-3.8-flash-high",
    "MODEL_PLACEHOLDER_M319": "gemini-3.8-flash-medium",
    "MODEL_PLACEHOLDER_M320": "gemini-3.8-flash-low",
    "MODEL_PLACEHOLDER_M35": "claude-sonnet-4-6",
    "MODEL_PLACEHOLDER_M26": "claude-opus-4-6-thinking",
}

DISPLAY_TO_MODEL = [
    (re.compile(r"gemini\s*4\s*carbon", re.I), "gemini-4-carbon"),
    (re.compile(r"gemini\s*4\s*neon", re.I), "gemini-4-neon"),
    (re.compile(r"gemini\s*4\s*argon", re.I), "gemini-4-argon"),
    (re.compile(r"gemini\s*4\s*hydrogen", re.I), "gemini-4-hydrogen"),
    (re.compile(r"gemini\s*3\.8\s*flash", re.I), "gemini-3.8-flash"),
    (re.compile(r"gemini\s*3\.1\s*pro", re.I), "gemini-3.1-pro-preview"),
    (re.compile(r"gemini\s*3\s*flash", re.I), "gemini-3-flash"),
    (re.compile(r"claude\s*sonnet\s*4\.6", re.I), "claude-sonnet-4-6"),
    (re.compile(r"claude\s*opus\s*4\.6", re.I), "claude-opus-4-6"),
]

CTRL_RE = re.compile(r"[\x00-\x08\x0e-\x1f\x7f\ufffd]")
FILE_URI_RE = re.compile(r"file:///[^\x00-\x1f\x7f\"'\s]+", re.I)
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")


def read_varint(buf, offset):
    result = 0
    shift = 0
    n = len(buf)
    while offset < n:
        b = buf[offset]
        offset += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, offset
        shift += 7
        if shift > 64:
            return None
    return None


def parse_proto(buf):
    fields = []
    if not buf:
        return fields
    offset = 0
    n = len(buf)
    while offset < n:
        res = read_varint(buf, offset)
        if res is None:
            break
        tag, offset = res
        fnum = tag >> 3
        wtype = tag & 7
        if fnum <= 0:
            break
        if wtype == 0:
            vres = read_varint(buf, offset)
            if vres is None:
                break
            val, offset = vres
            fields.append((fnum, 0, val, None))
        elif wtype == 1:
            if offset + 8 > n:
                break
            fields.append((fnum, 1, None, buf[offset : offset + 8]))
            offset += 8
        elif wtype == 2:
            lres = read_varint(buf, offset)
            if lres is None:
                break
            length, offset = lres
            if length < 0 or offset + length > n:
                break
            fields.append((fnum, 2, None, buf[offset : offset + length]))
            offset += length
        elif wtype == 5:
            if offset + 4 > n:
                break
            fields.append((fnum, 5, None, buf[offset : offset + 4]))
            offset += 4
        else:
            break
    return fields


def first_field(fields, num):
    for f in fields:
        if f[0] == num:
            return f
    return None


def field_text(f):
    if not f or not f[3]:
        return None
    try:
        t = bytes(f[3]).decode("utf-8", errors="replace")
    except Exception:
        return None
    if not t or CTRL_RE.search(t):
        return None
    return t


def field_pos_int(f):
    if not f or f[2] is None:
        return 0
    v = int(f[2])
    return v if 0 < v < (1 << 53) else 0


def parse_iso_ms(s):
    if not s:
        return 0
    try:
        s2 = s.replace("Z", "+00:00")
        dt = datetime.fromisoformat(s2)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def proto_ts_ms(f):
    if not f:
        return 0
    txt = field_text(f)
    if txt:
        ms = parse_iso_ms(txt)
        if ms > 1_000_000_000_000:
            return ms
    if f[3]:
        sub = parse_proto(f[3])
        sec_f = first_field(sub, 1)
        if sec_f and sec_f[2] is not None:
            nanos_f = first_field(sub, 2)
            nanos = nanos_f[2] if (nanos_f and nanos_f[2] is not None) else 0
            ms = int(sec_f[2]) * 1000 + int(nanos) // 1_000_000
            if ms > 1_000_000_000_000:
                return ms
    if f[2] is not None:
        raw = int(f[2])
        ms = raw * 1000 if raw < 1_000_000_000_000 else raw
        if ms > 1_000_000_000_000:
            return ms
    return 0


def clean_title(raw):
    if not raw:
        return ""
    s = re.sub(r"\\n|\\r|\\t", " ", str(raw))
    s = re.sub(r"@\[[^\]]+\]", " ", s)
    s = re.sub(r"```[\s\S]*?```", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > 72:
        s = s[:72].rstrip() + "…"
    return s


def resolve_ag_model(chat_fields):
    attrs = {}
    for f in chat_fields:
        if f[0] == 20 and f[3]:
            kv = parse_proto(f[3])
            k = field_text(first_field(kv, 1))
            v = field_text(first_field(kv, 2))
            if k and v:
                attrs[k] = v
    display_name = field_text(first_field(chat_fields, 21))
    model_enum = attrs.get("model_enum", "")
    placeholder = PLACEHOLDER_MODELS.get(model_enum)
    if not display_name and placeholder:
        return placeholder
    raw = field_text(first_field(chat_fields, 19)) or model_enum or display_name or "unknown"
    if raw.upper().startswith("MODEL_PLACEHOLDER_") and raw in PLACEHOLDER_MODELS:
        raw = PLACEHOLDER_MODELS[raw]
    elif raw == "gemini-pro-default" and display_name:
        for pat, mapped in DISPLAY_TO_MODEL:
            if pat.search(display_name):
                raw = mapped
                break
    return raw


def extract_ag_created_ms(chat_fields):
    mf = first_field(chat_fields, 9)
    if not mf or not mf[3]:
        return 0
    sub = parse_proto(mf[3])
    return proto_ts_ms(first_field(sub, 4))


def extract_ag_step_index(conn):
    step_by_resp = {}
    step_by_gidx = {}
    first_ts = 0
    try:
        cur = conn.execute("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx")
        for (_sidx, meta) in cur.fetchall():
            if not meta:
                continue
            buf = meta.encode("utf-8") if isinstance(meta, str) else bytes(meta)
            sf = parse_proto(buf)
            ts_ms = (
                proto_ts_ms(first_field(sf, 7))
                or proto_ts_ms(first_field(sf, 8))
                or proto_ts_ms(first_field(sf, 1))
                or proto_ts_ms(first_field(sf, 6))
                or proto_ts_ms(first_field(sf, 32))
            )
            if not ts_ms:
                continue
            if not first_ts or ts_ms < first_ts:
                first_ts = ts_ms

            f20 = first_field(sf, 20)
            owner_cid = ""
            gidx = None
            if f20 and f20[3]:
                m = parse_proto(f20[3])
                owner_cid = field_text(first_field(m, 4)) or ""
                gf = first_field(m, 3)
                if gf and gf[2] is not None:
                    gidx = int(gf[2])

            info = (ts_ms, owner_cid)
            resp35 = field_text(first_field(sf, 35))
            if resp35 and resp35 not in step_by_resp:
                step_by_resp[resp35] = info

            f9 = first_field(sf, 9)
            if f9 and f9[3]:
                u = parse_proto(f9[3])
                resp11 = field_text(first_field(u, 11)) or field_text(first_field(u, 7))
                if resp11 and resp11 not in step_by_resp:
                    step_by_resp[resp11] = info
                step_by_gidx[gidx if gidx is not None else 0] = info
            elif gidx is not None and gidx not in step_by_gidx:
                step_by_gidx[gidx] = info
    except Exception:
        pass
    return first_ts, step_by_resp, step_by_gidx


def extract_ag_project(conn, fallback):
    try:
        cur = conn.execute("SELECT data FROM trajectory_metadata_blob")
        parts = []
        for (blob,) in cur.fetchall():
            if blob:
                parts.append(bytes(blob).decode("utf-8", errors="ignore"))
        text = " ".join(parts)
        m = FILE_URI_RE.search(text)
        if m:
            p = unquote(urlparse(m.group(0)).path).rstrip("/")
            base = os.path.basename(p)
            if base and base not in ("/", "."):
                return base
    except Exception:
        pass
    return fallback


def extract_ag_title(ag_root, cascade_id):
    tp = os.path.join(ag_root, "brain", cascade_id, ".system_generated", "logs", "transcript.jsonl")
    if not os.path.exists(tp):
        return ""
    try:
        with open(tp, "rb") as fp:
            chunk = fp.read(65536).decode("utf-8", errors="ignore")
        m = USER_REQ_RE.search(chunk)
        if m and m.group(1):
            return clean_title(m.group(1))
    except Exception:
        pass
    return ""


def load_ag_summaries(ag_root):
    res = {}
    sp = os.path.join(ag_root, "conversation_summaries.db")
    if not os.path.exists(sp):
        return res
    conn = None
    try:
        conn = sqlite3.connect(f"file:{sp}?mode=ro", uri=True, timeout=2.0)
        for cid, title, parent_id, agent_name, ws_uris, proj_id in conn.execute(
            "SELECT conversation_id, title, parent_conversation_id, agent_name, workspace_uris, project_id FROM conversation_summaries"
        ).fetchall():
            if not cid:
                continue
            res[cid] = {
                "title": (title or "").strip(),
                "parent_id": (parent_id or "").strip(),
                "agent_name": (agent_name or "").strip(),
                "workspace_uris": (ws_uris or "").strip(),
                "project_id": (proj_id or "").strip(),
            }
    except Exception:
        pass
    finally:
        if conn:
            try:
                conn.close()
            except Exception:
                pass
    return res


def ag_project_from_uri(uri_str):
    if not uri_str:
        return ""
    m = FILE_URI_RE.search(str(uri_str))
    if not m:
        return ""
    try:
        p = unquote(urlparse(m.group(0)).path).rstrip("/")
        if re.search(r"/\.gemini/antigravity/scratch(/|$)", p, re.I):
            return "Antigravity Quick Chat"
        b = os.path.basename(p)
        if b and b not in ("/", "."):
            return b
    except Exception:
        pass
    return ""


def collect_antigravity(device, state_map, force_full, device_id=None):
    key_id = device_id or device
    home = os.path.expanduser("~")
    roots = [
        (os.path.join(home, ".gemini", "antigravity"), "Antigravity Quick Chat"),
        (os.path.join(home, ".gemini", "antigravity-cli"), "antigravity-cli"),
        (os.path.join(home, ".gemini", "antigravity-ide"), "antigravity-ide"),
    ]
    calls = []
    synced = []
    enumerated = []
    session_titles = []

    for ag_root, fallback_proj in roots:
        conv_dir = os.path.join(ag_root, "conversations")
        if not os.path.isdir(conv_dir):
            continue
        db_files = [f for f in os.listdir(conv_dir) if f.endswith(".db")]
        existing_cids = {f[:-3] for f in db_files}
        summaries = load_ag_summaries(ag_root)
        for cid, s in summaries.items():
            if s.get("title"):
                session_titles.append([f"{key_id}:ag:{cid}", clean_title(s["title"])])
        title_cache = {}

        def get_title(cid, proj):
            if cid in title_cache:
                return title_cache[cid]
            s = summaries.get(cid)
            t = clean_title(s["title"]) if s and s["title"] else ""
            if not t and s and s["parent_id"]:
                ps = summaries.get(s["parent_id"])
                if ps and ps["title"]:
                    prefix = f"[{s['agent_name']}] " if s["agent_name"] else ""
                    t = clean_title(prefix + ps["title"])
            if not t:
                t = extract_ag_title(ag_root, cid) or f"{cid[:8]} ({proj})"
            title_cache[cid] = t
            return t

        def get_project(cid, conn):
            s = summaries.get(cid)
            if s:
                from_uri = ag_project_from_uri(s["workspace_uris"])
                if from_uri:
                    return from_uri
            from_blob = extract_ag_project(conn, "")
            if from_blob:
                return from_blob
            if s and s["project_id"] and s["project_id"] != "outside-of-project":
                return s["project_id"]
            return fallback_proj

        for fname in db_files:
            full_path = os.path.join(conv_dir, fname)
            try:
                st = os.stat(full_path)
                mtime_ms = st.st_mtime * 1000.0
                size = st.st_size
                wal = full_path + "-wal"
                if os.path.exists(wal):
                    wst = os.stat(wal)
                    mtime_ms = max(mtime_ms, wst.st_mtime * 1000.0)
                    size += wst.st_size
            except Exception:
                continue

            fkey = f"{key_id}:antigravity:{full_path}"
            enumerated.append(fkey)
            prev = state_map.get(fkey)
            if not force_full and prev and abs(prev[0] - mtime_ms) < 1 and prev[1] == size:
                continue

            cascade_id = fname[:-3]
            conn = None
            try:
                uri = f"file:{full_path}?mode=ro"
                conn = sqlite3.connect(uri, uri=True, timeout=2.0)
                rows = conn.execute("SELECT idx, data FROM gen_metadata ORDER BY idx").fetchall()
                if not rows:
                    synced.append({"file_key": fkey, "device": key_id, "tool": "antigravity", "mtime_ms": mtime_ms, "size": size})
                    continue
                project = get_project(cascade_id, conn)
                first_ts, step_by_resp, step_by_gidx = extract_ag_step_index(conn)
                last_ts = first_ts or int(mtime_ms)

                for idx, data in rows:
                    if not data:
                        continue
                    raw_bytes = data.encode("utf-8") if isinstance(data, str) else bytes(data)
                    root_f = parse_proto(raw_bytes)
                    chat_f_entry = first_field(root_f, 1)
                    if not chat_f_entry or not chat_f_entry[3]:
                        continue
                    chat_f = parse_proto(chat_f_entry[3])
                    usage_entry = first_field(chat_f, 4)
                    if not usage_entry or not usage_entry[3]:
                        continue
                    uf = parse_proto(usage_entry[3])

                    in_uncached = field_pos_int(first_field(uf, 2))
                    tot_out_f = first_field(uf, 3)
                    tot_out = field_pos_int(tot_out_f)
                    cache_write = field_pos_int(first_field(uf, 4))
                    cache_read = field_pos_int(first_field(uf, 5))
                    thinking = field_pos_int(first_field(uf, 9))
                    resp_out = field_pos_int(first_field(uf, 10))
                    if tot_out_f and tot_out_f[2] is not None:
                        if resp_out + thinking != tot_out:
                            kept = min(thinking, tot_out)
                            resp_out = max(0, tot_out - kept)
                            thinking = kept

                    if in_uncached == 0 and cache_read == 0 and cache_write == 0 and tot_out == 0 and resp_out == 0 and thinking == 0:
                        continue

                    raw_resp_id = field_text(first_field(uf, 11)) or field_text(first_field(uf, 7)) or ""
                    step_info = (step_by_resp.get(raw_resp_id) if raw_resp_id else None) or step_by_gidx.get(idx)
                    owner_cid = step_info[1] if step_info else ""

                    # Skip inherited parent-trajectory calls copied into compaction/fork DBs when parent DB exists
                    if owner_cid and owner_cid != cascade_id and owner_cid in existing_cids:
                        continue

                    raw_model = resolve_ag_model(chat_f)
                    exact_ts = (step_info[0] if step_info else 0) or extract_ag_created_ms(chat_f)
                    ts_ms = exact_ts or last_ts
                    if exact_ts:
                        last_ts = exact_ts

                    eff_cid = owner_cid or cascade_id
                    title = get_title(eff_cid, project)
                    call_id = f"antigravity:{key_id}:resp:{raw_resp_id}" if raw_resp_id else f"antigravity:{key_id}:{eff_cid}:{idx}"

                    calls.append({
                        "id": call_id,
                        "device": device,
                        "device_id": key_id,
                        "tool": "antigravity",
                        "raw_model": raw_model,
                        "project": project,
                        "session_id": f"{key_id}:ag:{eff_cid}",
                        "session_title": title,
                        "ts_ms": ts_ms,
                        "input_uncached": in_uncached,
                        "cache_read": cache_read,
                        "cache_write": cache_write,
                        "output_visible": resp_out,
                        "reasoning": thinking,
                    })

                synced.append({"file_key": fkey, "device": key_id, "tool": "antigravity", "mtime_ms": mtime_ms, "size": size})
            except Exception:
                pass
            finally:
                if conn:
                    try:
                        conn.close()
                    except Exception:
                        pass
    return calls, synced, enumerated, session_titles


def collect_codex(device, state_map, force_full, device_id=None):
    key_id = device_id or device
    home = os.path.expanduser("~")
    codex_dir = os.path.join(home, ".codex")
    if not os.path.isdir(codex_dir):
        return [], [], [], []

    title_map = {}
    idx_path = os.path.join(codex_dir, "session_index.jsonl")
    if os.path.exists(idx_path):
        try:
            with open(idx_path, "r", encoding="utf-8", errors="ignore") as fp:
                for line in fp:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        o = json.loads(line)
                        if o.get("id") and o.get("thread_name"):
                            title_map[o["id"]] = str(o["thread_name"]).strip()
                    except Exception:
                        pass
        except Exception:
            pass

    seen_stem = set()
    files = []
    for sub in ("sessions", "archived_sessions"):
        root = os.path.join(codex_dir, sub)
        if not os.path.isdir(root):
            continue
        for dp, _, fns in os.walk(root):
            for fn in fns:
                if fn.endswith(".jsonl") or fn.endswith(".jsonl.zst"):
                    stem = fn[:-4] if fn.endswith(".zst") else fn
                    if stem in seen_stem:
                        continue
                    seen_stem.add(stem)
                    files.append(os.path.join(dp, fn))

    calls = []
    synced = []
    enumerated = []

    for full_path in files:
        try:
            st = os.stat(full_path)
            mtime_ms = st.st_mtime * 1000.0
            size = st.st_size
        except Exception:
            continue

        fkey = f"{key_id}:codex:{full_path}"
        enumerated.append(fkey)
        prev = state_map.get(fkey)
        if not force_full and prev and abs(prev[0] - mtime_ms) < 1 and prev[1] == size:
            continue

        session_id = re.sub(r"\.jsonl(\.zst)?$", "", os.path.basename(full_path))
        cwd = ""
        cur_model = "unknown"
        service_tier = "standard"
        first_prompt = ""
        forked_cutoff_ms = 0
        prev_tot_key = ""
        prev_tot = None
        seq = 0
        file_calls = []

        proc = None
        fp = None
        read_ok = False
        try:
            if full_path.endswith(".zst"):
                proc = subprocess.Popen(["zstd", "-dc", full_path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="ignore")
                fp = proc.stdout
            else:
                fp = open(full_path, "r", encoding="utf-8", errors="ignore")
            for line in fp:
                if not line:
                    continue
                if ("token_count" not in line and "session_meta" not in line and "turn_context" not in line
                        and "service_tier" not in line and "thread_settings" not in line
                        and (first_prompt or ("user_message" not in line and "input_text" not in line))):
                    continue
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception:
                    continue

                et = ev.get("type")
                pl = ev.get("payload") or {}
                ts_val = (pl.get("thread_settings") or {}).get("service_tier") or pl.get("service_tier")
                if ts_val:
                    tlow = str(ts_val).lower()
                    if tlow in ("priority", "fast"):
                        service_tier = "priority"
                    elif tlow in ("ultrafast", "flex", "standard"):
                        service_tier = tlow
                    elif tlow == "default":
                        service_tier = "standard"
                if et == "session_meta":
                    if pl.get("id") or pl.get("session_id"):
                        session_id = pl.get("id") or pl.get("session_id")
                    if pl.get("cwd"):
                        cwd = pl["cwd"]
                    if pl.get("model"):
                        cur_model = pl["model"]
                    if pl.get("forked_from_id") and pl.get("timestamp"):
                        fms = parse_iso_ms(pl["timestamp"])
                        if fms > 0:
                            forked_cutoff_ms = fms
                    continue
                if et == "turn_context":
                    if pl.get("cwd"):
                        cwd = pl["cwd"]
                    if pl.get("model"):
                        cur_model = pl["model"]
                    continue
                if not first_prompt and et == "event_msg" and pl.get("type") == "user_message" and pl.get("message"):
                    first_prompt = clean_title(pl["message"])
                    continue
                if not first_prompt and et == "response_item" and pl.get("role") == "user" and isinstance(pl.get("content"), list):
                    for b in pl["content"]:
                        if isinstance(b, dict) and b.get("type") == "input_text" and b.get("text") and not str(b["text"]).startswith("<environment_context>"):
                            first_prompt = clean_title(b["text"])
                            break
                if et == "event_msg" and pl.get("type") == "token_count" and pl.get("info"):
                    info = pl["info"]
                    tot = info.get("total_token_usage")
                    last = info.get("last_token_usage")
                    if not tot and not last:
                        continue
                    ts_ms = parse_iso_ms(ev.get("timestamp")) or int(mtime_ms)
                    cur_tot = None
                    if tot:
                        c_in = max(0, int(tot.get("input_tokens") or 0))
                        c_cr = max(0, int(tot.get("cached_input_tokens") or 0))
                        c_cw = max(0, int(tot.get("cache_write_input_tokens") or 0))
                        c_out = max(0, int(tot.get("output_tokens") or 0))
                        c_reas = max(0, int(tot.get("reasoning_output_tokens") or 0))
                        cur_tot = (c_in, c_out, c_cr, c_cw, c_reas)
                        tkey = f"{c_in}:{c_cr}:{c_cw}:{c_out}:{c_reas}"
                        if tkey == prev_tot_key:
                            continue
                        prev_tot_key = tkey
                    d_in = d_cr = d_cw = d_out = d_reas = 0
                    if last:
                        d_in = max(0, int(last.get("input_tokens") or 0))
                        d_cr = max(0, int(last.get("cached_input_tokens") or 0))
                        d_cw = max(0, int(last.get("cache_write_input_tokens") or 0))
                        d_out = max(0, int(last.get("output_tokens") or 0))
                        d_reas = max(0, int(last.get("reasoning_output_tokens") or 0))
                        if cur_tot is not None:
                            prev_tot = cur_tot
                        elif prev_tot is not None:
                            prev_tot = (
                                prev_tot[0] + d_in,
                                prev_tot[1] + d_out,
                                prev_tot[2] + d_cr,
                                prev_tot[3] + d_cw,
                                prev_tot[4] + d_reas,
                            )
                        else:
                            prev_tot = (d_in, d_out, d_cr, d_cw, d_reas)
                    elif cur_tot is not None:
                        c_in, c_out, c_cr, c_cw, c_reas = cur_tot
                        if prev_tot is not None and c_in >= prev_tot[0] and c_out >= prev_tot[1]:
                            d_in = c_in - prev_tot[0]
                            d_out = c_out - prev_tot[1]
                            d_cr = max(0, c_cr - prev_tot[2])
                            d_cw = max(0, c_cw - prev_tot[3])
                            d_reas = max(0, c_reas - prev_tot[4])
                        else:
                            # First cumulative event OR genuine cumulative counter reset
                            d_in, d_out, d_cr, d_cw, d_reas = c_in, c_out, c_cr, c_cw, c_reas
                        prev_tot = cur_tot
                    if forked_cutoff_ms > 0 and ts_ms < forked_cutoff_ms:
                        continue

                    if d_in == 0 and d_out == 0 and d_cr == 0 and d_cw == 0:
                        continue

                    cache_read = min(d_cr, d_in)
                    in_uncached = max(0, d_in - cache_read)
                    reasoning = min(d_reas, d_out)
                    out_vis = max(0, d_out - reasoning)
                    raw_model = info.get("model") or cur_model or "unknown"
                    norm_cwd = cwd.rstrip("/")
                    tmp_m = re.match(r"^/(?:private/)?(?:var/)?tmp/([^/]+)(?:/|$)", norm_cwd)
                    if (
                        not norm_cwd
                        or re.search(r"/Documents/Codex/\d{4}-\d{2}-\d{2}(/|$)", norm_cwd, re.I)
                        or re.search(r"/\.codex/(scratch|playground|worktrees)(/|$)", norm_cwd, re.I)
                    ):
                        proj = "Codex Quick Chat"
                    elif re.search(r"/\.gemini/antigravity/(?:brain/[^/]+/)?scratch(/|$)", norm_cwd, re.I):
                        proj = "Antigravity Quick Chat"
                    elif tmp_m:
                        proj = tmp_m.group(1)
                    elif norm_cwd in ("/tmp", "/private/tmp", "/var/tmp"):
                        proj = "Temp / Scratch"
                    elif norm_cwd == home:
                        proj = "Home"
                    else:
                        proj = os.path.basename(norm_cwd) or "Codex Quick Chat"
                    title = title_map.get(session_id) or first_prompt or f"{session_id[:8]} ({proj})"
                    seq += 1
                    ordinal = ev.get("ordinal") if ev.get("ordinal") is not None else seq
                    file_calls.append({
                        "id": f"codex:{key_id}:{session_id}:{ordinal}",
                        "device": device,
                        "device_id": key_id,
                        "tool": "codex",
                        "raw_model": raw_model,
                        "service_tier": service_tier,
                        "project": proj,
                        "session_id": f"{key_id}:codex:{session_id}",
                        "session_title": title,
                        "ts_ms": ts_ms,
                        "input_uncached": in_uncached,
                        "cache_read": cache_read,
                        "cache_write": d_cw,
                        "output_visible": out_vis,
                        "reasoning": reasoning,
                    })
            read_ok = True
        except Exception:
            read_ok = False
        finally:
            if fp:
                try:
                    fp.close()
                except Exception:
                    pass
            if proc:
                try:
                    rc = proc.wait(timeout=10)
                    if rc != 0:
                        read_ok = False
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    read_ok = False

        if read_ok:
            calls.extend(file_calls)
            synced.append({"file_key": fkey, "device": key_id, "tool": "codex", "mtime_ms": mtime_ms, "size": size})

    session_titles = [[f"{key_id}:codex:{sid}", clean_title(t)] for sid, t in title_map.items() if t]
    return calls, synced, enumerated, session_titles


DSH_LOG_RE = re.compile(r"^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$")


def collect_dsh(device, state_map, force_full, device_id=None):
    key_id = device_id or device
    home = os.path.expanduser("~")
    dsh_dir = os.path.join(home, ".dsh", "sessions")
    if not os.path.isdir(dsh_dir):
        return [], [], []

    files = []
    for dp, _, fns in os.walk(dsh_dir):
        for fn in fns:
            if DSH_LOG_RE.match(fn):
                files.append(os.path.join(dp, fn))

    calls = []
    synced = []
    enumerated = []

    for full_path in files:
        try:
            st = os.stat(full_path)
            mtime_ms = st.st_mtime * 1000.0
            size = st.st_size
        except Exception:
            continue

        fkey = f"{key_id}:dsh:{full_path}"
        enumerated.append(fkey)
        prev = state_map.get(fkey)
        if not force_full and prev and abs(prev[0] - mtime_ms) < 1 and prev[1] == size:
            continue

        session_id = os.path.basename(os.path.dirname(full_path))
        project = "dsh"
        cur_model = "deepseek-flash"
        first_prompt = ""
        file_calls = []

        proc = None
        fp = None
        read_ok = False
        try:
            if full_path.endswith(".zstd"):
                proc = subprocess.Popen(["zstd", "-dc", full_path], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="ignore")
                fp = proc.stdout
            else:
                fp = open(full_path, "r", encoding="utf-8", errors="ignore")

            for line in fp:
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except Exception:
                    continue

                et = ev.get("type")
                if et == "session":
                    if ev.get("id"):
                        session_id = str(ev["id"])
                    if ev.get("cwd"):
                        base = os.path.basename(str(ev["cwd"]).replace("\\", "/").rstrip("/"))
                        if base:
                            project = base
                    continue

                if et == "request/header":
                    cfg_model = (((ev.get("data") or {}).get("header") or {}).get("config") or {}).get("model")
                    if cfg_model:
                        cur_model = str(cfg_model)
                    continue

                if not first_prompt and et == "user/message":
                    src = (ev.get("data") or {}).get("source") or {}
                    if src.get("kind") != "time-context":
                        content = (ev.get("data") or {}).get("content")
                        if isinstance(content, list):
                            for c in content:
                                if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                                    first_prompt = clean_title(c["text"])
                                    break
                        elif isinstance(content, str):
                            first_prompt = clean_title(content)
                    continue

                if et == "assistant/message" and isinstance((ev.get("data") or {}).get("usage"), dict):
                    data = ev["data"]
                    u = data["usage"]
                    in_uncached = max(0, int(u.get("inputTokens") or 0))
                    out_total = max(0, int(u.get("outputTokens") or 0))
                    cache_read = max(0, int(u.get("cacheReadTokens") or 0))
                    cache_write = max(0, int(u.get("cacheWriteTokens") or 0))
                    reasoning = min(max(0, int(u.get("reasoningTokens") or 0)), out_total)
                    out_vis = max(0, out_total - reasoning)
                    if in_uncached == 0 and out_total == 0 and cache_read == 0:
                        continue
                    tval = ev.get("time")
                    ts_ms = int(tval) if isinstance(tval, (int, float)) and tval > 1e12 else int(mtime_ms)
                    raw_model = data.get("model") or cur_model or "deepseek-flash"
                    title = first_prompt or f"{session_id[:12]} ({project})"
                    seq_id = ev.get("seq")
                    if seq_id is None:
                        seq_id = f"{data.get('turn', 0)}_{data.get('step', 0)}"
                    file_calls.append({
                        "id": f"dsh:{key_id}:{session_id}:{seq_id}",
                        "device": device,
                        "device_id": key_id,
                        "tool": "dsh",
                        "raw_model": raw_model,
                        "service_tier": "standard",
                        "project": project,
                        "session_id": f"{key_id}:dsh:{session_id}",
                        "session_title": title,
                        "ts_ms": ts_ms,
                        "input_uncached": in_uncached,
                        "cache_read": cache_read,
                        "cache_write": cache_write,
                        "output_visible": out_vis,
                        "reasoning": reasoning,
                    })
            read_ok = True
        except Exception:
            read_ok = False
        finally:
            if fp:
                try:
                    fp.close()
                except Exception:
                    pass
            if proc:
                try:
                    rc = proc.wait(timeout=10)
                    if rc != 0:
                        read_ok = False
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    read_ok = False

        if read_ok:
            calls.extend(file_calls)
            synced.append({"file_key": fkey, "device": key_id, "tool": "dsh", "mtime_ms": mtime_ms, "size": size})

    return calls, synced, enumerated


def main():
    import socket
    default_dev = socket.gethostname() or "linux-host"
    cfg = globals().get("__tb_cfg__")
    if isinstance(cfg, dict):
        device = cfg.get("device") or default_dev
        force_full = bool(cfg.get("forceFull", False))
        state_map = cfg.get("state") if isinstance(cfg.get("state"), dict) else {}
    else:
        device = sys.argv[1] if len(sys.argv) > 1 else default_dev
        force_full = (sys.argv[2] == "1") if len(sys.argv) > 2 else False
        state_map = {}
        if len(sys.argv) > 3 and sys.argv[3]:
            try:
                raw = gzip.decompress(base64.b64decode(sys.argv[3])).decode("utf-8")
                state_map = json.loads(raw)
            except Exception:
                state_map = {}

    ag_calls, ag_synced, ag_enum, ag_titles = collect_antigravity(device, state_map, force_full)
    cx_calls, cx_synced, cx_enum, cx_titles = collect_codex(device, state_map, force_full)
    dsh_calls, dsh_synced, dsh_enum = collect_dsh(device, state_map, force_full)
    out = {
        "device": device,
        "calls": ag_calls + cx_calls + dsh_calls,
        "syncedFiles": ag_synced + cx_synced + dsh_synced,
        "enumeratedByTool": {
            "antigravity": ag_enum,
            "codex": cx_enum,
            "dsh": dsh_enum,
        },
        "sessionTitlesByTool": {
            "antigravity": ag_titles,
            "codex": cx_titles,
        },
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
