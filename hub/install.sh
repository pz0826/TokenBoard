#!/usr/bin/env bash
set -euo pipefail
umask 077

# TokenBoard Family Tailscale Hub v2.0 — One-Command Headless Installer (Linux / macOS)
# Works both from a cloned TokenBoard repo (`./hub/install.sh`) and an extracted release bundle.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="${TOKENBOARD_HUB_DIR:-$HOME/.local/share/tokenboard-hub}"
BIND_HOST=""
PORT="4850"
HUB_NAME=""
DEVICE_NAME=""
NO_SELF_COLLECT=0

usage() {
  cat <<EOF
Usage: $0 [options]
  --host <tailscale-ip>   Bind address (default: auto-detected via \`tailscale ip -4\`)
  --port <port>           Listen port (default: 4850)
  --name <hub-name>       Display name for this Family Hub
  --device-name <name>    Host device name for self-collection (default: hostname)
  --dir <path>            Install directory (default: ~/.local/share/tokenboard-hub)
  --no-self-collect       Disable local log collection on the Hub host
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) BIND_HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --name) HUB_NAME="$2"; shift 2 ;;
    --device-name) DEVICE_NAME="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --no-self-collect) NO_SELF_COLLECT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

# 1. Verify Python 3.8+ with built-in sqlite3
if ! command -v python3 >/dev/null 2>&1; then
  echo "ERROR: python3 is required (Python 3.8+ stdlib only, zero pip dependencies)." >&2
  exit 1
fi
python3 - <<'PY'
import sys, sqlite3
if sys.version_info < (3, 8):
    sys.exit("ERROR: Python 3.8+ is required")
PY

# 2. Locate hub.py, hub_admin.html, remote_collect.py
if [[ -f "$SCRIPT_DIR/hub.py" ]]; then
  SRC_DIR="$SCRIPT_DIR"
elif [[ -f "$SCRIPT_DIR/../server/hub.py" ]]; then
  SRC_DIR="$(cd "$SCRIPT_DIR/../server" && pwd)"
else
  echo "ERROR: Could not locate hub.py next to install.sh or in ../server/." >&2
  exit 1
fi

# 3. Detect Tailscale IPv4 if --host was not provided
if [[ -z "$BIND_HOST" ]]; then
  if command -v tailscale >/dev/null 2>&1; then
    BIND_HOST="$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
  fi
fi
if [[ -z "$BIND_HOST" ]]; then
  echo "Could not auto-detect Tailscale IPv4 via \`tailscale ip -4\`." >&2
  echo "Please pass your Tailscale IP explicitly, e.g.:  $0 --host 100.x.y.z" >&2
  exit 1
fi

echo "==> Installing TokenBoard Hub v2.0 into $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR"
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
cp "$SRC_DIR/hub.py" "$INSTALL_DIR/hub.py"
cp "$SRC_DIR/hub_admin.html" "$INSTALL_DIR/hub_admin.html"
cp "$SRC_DIR/remote_collect.py" "$INSTALL_DIR/remote_collect.py"
chmod 755 "$INSTALL_DIR/hub.py"

CFG_PATH="$INSTALL_DIR/hub_config.json"
IS_NEW_INIT=0
if [[ ! -f "$CFG_PATH" ]]; then
  IS_NEW_INIT=1
  INIT_ARGS=(--config "$CFG_PATH" init --host "$BIND_HOST" --port "$PORT")
  [[ -n "$HUB_NAME" ]] && INIT_ARGS+=(--name "$HUB_NAME")
  [[ -n "$DEVICE_NAME" ]] && INIT_ARGS+=(--device-name "$DEVICE_NAME")
  [[ "$NO_SELF_COLLECT" -eq 1 ]] && INIT_ARGS+=(--no-self-collect)
  python3 "$INSTALL_DIR/hub.py" "${INIT_ARGS[@]}"
else
  echo "    Existing $CFG_PATH detected — preserving Hub identity, devices, and adminToken."
fi

# 4. Install & enable systemd --user service on Linux
if [[ "$(uname -s)" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  PYTHON_BIN="$(command -v python3)"
  cat > "$UNIT_DIR/tokenboard-hub.service" <<UNIT
[Unit]
Description=TokenBoard Family Tailscale Sync Hub v2.0
After=network-online.target

[Service]
Type=simple
WorkingDirectory="$INSTALL_DIR"
ExecStart="$PYTHON_BIN" "$INSTALL_DIR/hub.py" --config "$CFG_PATH"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  systemctl --user enable --now tokenboard-hub.service
  systemctl --user restart tokenboard-hub.service
  sleep 1
  if systemctl --user is-active --quiet tokenboard-hub.service; then
    echo "==> systemd user service active: tokenboard-hub.service"
  else
    echo "WARNING: tokenboard-hub.service did not report active. Check: journalctl --user -u tokenboard-hub.service -n 30" >&2
  fi
  echo "    Tip: run \`sudo loginctl enable-linger $USER\` so the Hub keeps running after SSH logout."
else
  echo "==> Non-systemd host detected. Start the Hub manually with:"
  echo "    python3 \"$INSTALL_DIR/hub.py\" --config \"$CFG_PATH\""
fi

echo ""
echo "================================================================"
echo " TokenBoard Family Hub v2.0 Ready!"
echo "----------------------------------------------------------------"
echo " Admin Console : http://${BIND_HOST}:${PORT}/admin"
echo " Admin Token   : stored in $CFG_PATH (chmod 600)"
if [[ "$IS_NEW_INIT" -eq 1 && -t 1 ]]; then
  INVITE_URI="$(python3 "$INSTALL_DIR/hub.py" --config "$CFG_PATH" invite --label "Initial Family Invite" --uses 5 --hours 24)"
  echo " First Invite  : $INVITE_URI"
fi
echo ""
echo " Useful CLI commands:"
echo "   Generate invite : python3 \"$INSTALL_DIR/hub.py\" --config \"$CFG_PATH\" invite --label 'Windows PC' --uses 5 --hours 24"
echo "   List devices    : python3 \"$INSTALL_DIR/hub.py\" --config \"$CFG_PATH\" devices"
echo "   Revoke device   : python3 \"$INSTALL_DIR/hub.py\" --config \"$CFG_PATH\" revoke <deviceId> [--purge]"
echo "================================================================"
