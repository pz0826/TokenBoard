#!/bin/sh
set -eu
umask 077

CFG_PATH="${HUB_CONFIG_PATH:-/data/hub_config.json}"
PORT="${HUB_PORT:-4850}"
BIND_HOST="${HUB_BIND_HOST:-0.0.0.0}"
PUBLIC_URL="${HUB_PUBLIC_URL:-}"
HUB_NAME="${HUB_NAME:-}"
DEVICE_NAME="${HUB_DEVICE_NAME:-}"
SELF_COLLECT="${HUB_SELF_COLLECT:-}"

mkdir -p "$(dirname "$CFG_PATH")"

if [ ! -f "$CFG_PATH" ]; then
  if [ -z "$PUBLIC_URL" ]; then
    echo "WARNING: HUB_PUBLIC_URL is not set (e.g. http://100.x.y.z:4850). Invite links will use the request Host header." >&2
  fi
  EXTRA_FLAG=""
  if [ "$SELF_COLLECT" != "true" ] && [ "$SELF_COLLECT" != "1" ]; then
    EXTRA_FLAG="--no-self-collect"
  fi
  python3 /app/hub.py --config "$CFG_PATH" init \
    --host "$BIND_HOST" \
    --port "$PORT" \
    --name "${HUB_NAME:-Family Hub}" \
    --device-name "${DEVICE_NAME:-$(hostname)}" \
    $EXTRA_FLAG
fi

# Atomically sync explicitly provided non-secret runtime env overrides while preserving adminToken & device IDs
python3 - "$CFG_PATH" "$PUBLIC_URL" "$HUB_NAME" "$SELF_COLLECT" "$PORT" <<'PY'
import json, os, sys
cfg_path, pub_url, hub_name, self_collect, port = sys.argv[1:6]
with open(cfg_path, "r", encoding="utf-8") as fp:
    cfg = json.load(fp)
changed = False
if pub_url:
    clean = pub_url.rstrip("/")
    if cfg.get("publicUrl") != clean:
        cfg["publicUrl"] = clean
        changed = True
if hub_name and cfg.get("hubName") != hub_name:
    cfg["hubName"] = hub_name
    changed = True
if self_collect != "":
    val = self_collect.lower() in ("1", "true", "yes")
    if bool(cfg.get("selfCollectEnabled")) != val:
        cfg["selfCollectEnabled"] = val
        changed = True
if port and int(cfg.get("port", 4850)) != int(port):
    cfg["port"] = int(port)
    changed = True
if changed:
    tmp = f"{cfg_path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as fp:
        json.dump(cfg, fp, indent=2)
        fp.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, cfg_path)
PY

exec python3 /app/hub.py --config "$CFG_PATH"
