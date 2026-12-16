# TokenBoard Headless Family Hub v2.0

A zero-dependency Python 3.8+ sync hub (~20 MB RAM) designed to run on an always-on Linux box, NAS, or VPS inside your private [Tailscale](https://tailscale.com/) network.

## Security Model

- **Private Network Binding**: Binds strictly to your Tailscale IPv4 (`100.x.y.z`), never public interfaces.
- **No Shared Family Passwords**: The Hub issues short-lived, revocable `tb-invite://...` invite strings. Each Desktop App exchanges the invite once for a **unique per-device Bearer token** (`tb_dev_...`, stored SHA-256 hashed on the Hub).
- **Two-Way Active Disconnect**:
  - **Hub Admin** (`/admin` Web UI or CLI) can disconnect or kick & purge any device immediately (`401 device_revoked`) without affecting any other family device.
  - **Desktop App** (`Settings → Disconnect`) can leave cleanly with optional Hub/local cleanup.

---

## Option A: One-Command Linux Installer (Recommended)

```bash
chmod +x hub/install.sh
./hub/install.sh
```

Custom options:

```bash
./hub/install.sh --host 100.x.y.z --port 4850 --name "My Family Hub"
# Add --no-self-collect on a pure server that has no local Codex/Antigravity logs
```

On systemd Linux hosts, this automatically installs and starts `tokenboard-hub.service` (`systemctl --user`). To keep it running after SSH logout:

```bash
sudo loginctl enable-linger "$USER"
```

---

## Option B: Docker Compose

```bash
cd hub
TAILSCALE_IP=$(tailscale ip -4 | head -n 1) docker compose up -d --build
```

Inspect logs to get your initial `Admin Token`, or read `hub/hub-data/hub_config.json`.

Generate an invite string inside Docker:

```bash
docker exec tokenboard-hub python3 /app/hub.py --config /data/hub_config.json invite --label "Family PC" --uses 5 --hours 24
```

---

## Hub Admin Console & CLI

- **Web Admin Console**: Open `http://<tailscale-ip>:4850/admin` in any browser on your Tailscale network and unlock with `adminToken` from `hub_config.json`.
- **CLI Commands**:
  ```bash
  HUB="python3 ~/.local/share/tokenboard-hub/hub.py --config ~/.local/share/tokenboard-hub/hub_config.json"

  # Create a one-click tb-invite:// string
  $HUB invite --label "Windows Laptop" --uses 5 --hours 24

  # List registered devices & call counts
  $HUB devices

  # Rename this Hub host's display name (persisted & synced automatically to all family clients)
  $HUB rename-device "Home-Server"

  # Disconnect a device (keep its historical stats)
  $HUB revoke <deviceId>

  # Kick a device AND permanently purge its synced calls across the family
  $HUB revoke <deviceId> --purge
  ```
