<div align="center">
  <img src="docs/media/social-preview.png" alt="TokenBoard — Desktop Dashboard and Menu Bar Popover" width="100%" />

  <br />
  <br />

  <p><strong>Know where every AI token, dollar, and plan quota goes — across all your machines.</strong></p>
  <p>
    A fast, privacy-first desktop dashboard &amp; optional Tailscale Family Hub for
    <strong>Codex</strong>, <strong>Antigravity</strong>, and <strong>DeepSeek Harness</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/macOS-Native_Swift-111827?style=flat-square&logo=apple&logoColor=white" alt="macOS Native Swift" />
    <img src="https://img.shields.io/badge/Windows-Tauri_v2-0078D4?style=flat-square&logo=windows&logoColor=white" alt="Windows Tauri v2" />
    <img src="https://img.shields.io/badge/Hub-Tailscale_Sync-6366F1?style=flat-square&logo=tailscale&logoColor=white" alt="Tailscale Hub" />
    <img src="https://img.shields.io/badge/Idle_RAM-~17--20_MB-10B981?style=flat-square" alt="Low Memory" />
    <img src="https://img.shields.io/badge/License-MIT-71717A?style=flat-square" alt="MIT License" />
  </p>

  <p>
    <a href="#highlights">Highlights</a> &nbsp;·&nbsp;
    <a href="#live-tour">Live Tour</a> &nbsp;·&nbsp;
    <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
    <a href="#multi-device--family-sync">Family Hub</a> &nbsp;·&nbsp;
    <a href="#development">Development</a>
  </p>
</div>

---

## Highlights

- **Exact Costs, Locked in History** — Pulls live model rates from LiteLLM (including `Fast 2x`, `>272k` long-context, and `Flex` tiers) and locks each call's cost when synced, so future API price changes never rewrite past spend.
- **Live Plan Quotas (0 Tokens)** — Tracks remaining 5-hour &amp; weekly limits and reset countdowns right in the sidebar &amp; menu bar via official local CLIs (`codex` cross-device RPC + `agy`), with zero credential scraping.
- **Native &amp; Featherweight** — Native Swift menu bar popover on macOS (`~17 MB` idle) and native Tauri v2 click-to-expand system tray popover on Windows (`~20 MB` idle). No Electron bloat, no manual Node install required.
- **Private Multi-Device &amp; Family Sync** — Pair Mac, Windows, and Linux machines over your private Tailscale network using one-click `tb-invite://` codes, unique per-device tokens, two-way disconnect, and optional session-title anonymization.
- **100% Local-First Privacy** — Parses local session logs only. Zero cloud accounts, zero third-party telemetry, and zero access to your OAuth tokens.

---

## Live Tour

<div align="center">
  <img src="docs/media/demo.gif" alt="TokenBoard Interactive Demo" width="100%" />
  <sub>Menu bar popover to full dashboard · slice by <strong>Model / Device / Project / 100% Share</strong> · Cost Flow, stepless heatmap &amp; multi-tier rates · turn-by-turn sessions, 0-token quotas &amp; adaptive Dark/Light themes (<a href="docs/media/demo.mp4">HD MP4</a>).</sub>
</div>

<br />

### Menu Bar &amp; System Tray Popover

<div align="center">
  <img src="docs/media/menubar-popover.png" alt="TokenBoard macOS Menu Bar and Windows System Tray Popover Cards" width="100%" />
  <sub>One-click live popover card on both <strong>macOS Menu Bar</strong> and <strong>Windows System Tray</strong> — Today / 7D / 30D timeline, live Plan Quota, per-tool &amp; per-device breakdowns, and clickable Top Sessions loaded straight from SQLite in &lt;1 ms.</sub>
</div>

<br />

### Deep Analytics at a Glance

<div align="center">
  <img src="docs/media/analytics-dark.png" alt="Cost Flow, Token Activity Heatmap, and Top Models Leaderboard" width="100%" />
  <sub><strong>Cost Flow</strong> Sankey attribution · stepless rank-based <strong>Token Activity</strong> heatmap · frameless <strong>Top Models</strong> multi-tier price matrix.</sub>
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/sessions-dark.png" alt="Session Turn-by-Turn Context & Cost Trajectory" width="100%" />
      <br />
      <sub><strong>Sessions</strong> — Inspect turn-by-turn context growth, cache hits &amp; cumulative spend.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/settings-dark.png" alt="Appearance & Model Palette Settings" width="100%" />
      <br />
      <sub><strong>Appearance &amp; Settings</strong> — Custom model family color ladders, hover-to-trigger controls, Family Hub sync &amp; live quotas.</sub>
    </td>
  </tr>
</table>

---

## Supported Tools

| Tool | Tokens, Cache &amp; Cost | Live Plan Quota | Multi-Device Hub Sync |
| :--- | :---: | :---: | :---: |
| **OpenAI Codex** | Local JSONL (`.jsonl` / `.zst`) | Live `codex` CLI RPC (0 tokens) + log fallback | Yes |
| **Antigravity** | Local conversation logs | Live `agy` CLI (5h &amp; Weekly, 0 tokens) | Yes |
| **DeepSeek Harness (DSH)** | Local JSONL / `.zstd` | — | Yes |

---

## Quick Start

### 1. Install the Desktop App

Download the latest self-contained installer from **[GitHub Releases](https://github.com/pz0826/TokenBoard/releases)** — everything (including a standalone Node 24 runtime) is bundled:

| Platform | Installer | Notes |
| :--- | :--- | :--- |
| **macOS** *(Apple Silicon)* | `TokenBoard-<ver>-macos-arm64.dmg` | Drag `TokenBoard.app` to `/Applications`. *(Unsigned beta builds: right-click → Open or run `xattr -dr com.apple.quarantine /Applications/TokenBoard.app` once.)* |
| **Windows** *(x64)* | `TokenBoard-<ver>-windows-x64-setup.exe` or `.msi` | User-level installer, no admin required. |

TokenBoard works immediately in **Local Only** mode — just open it and your local usage appears automatically.

---

### 2. Multi-Device &amp; Family Sync *(Optional)*

Want a unified dashboard across your Mac, Windows PC, Linux box, or family members' devices? Run the zero-dependency **Headless Family Hub** (`~20 MB` RAM, Python 3.8+) on one always-on machine inside your [Tailscale](https://tailscale.com/) network:

```bash
git clone https://github.com/pz0826/TokenBoard.git
cd TokenBoard
./hub/install.sh
```

Then:
1. Open `http://<tailscale-ip>:4850/admin` (unlock with `adminToken` from `hub_config.json`) and click **Generate Invite String**.
2. Paste the single `tb-invite://...` code into **Settings → Sync &amp; Hub** on any Mac or Windows client.
3. Rename the Hub host anytime via `/admin` (**Rename**) or `hub.py rename-device`, and disconnect or purge any device from either side whenever you want.

See **[hub/README.md](hub/README.md)** for Docker Compose, systemd, and CLI commands.

---

## Development

<details>
<summary><strong>Run locally, test, and build installers from source</strong></summary>

Requires **Node.js 24+** (uses built-in `node:sqlite`) and **Python 3.8+** (for Hub tests).

```bash
npm install
npm run build        # Build React + ECharts frontend into dist-web/
npm run dev:server   # Start local server at http://127.0.0.1:4848
npm test             # Run all 33 core, Hub v2 security & Client<->Hub E2E tests
```

Build native desktop installers:

```bash
# macOS self-contained .app & .dmg
npm run build:dmg

# Windows Tauri v2 (on Windows with Rust + MSVC + standalone node.exe)
# $env:NODE_STANDALONE_BIN="C:\path\to\node.exe"
npm run build
npm run prepare:desktop
cd desktop && npx @tauri-apps/cli@2 build --bundles nsis,msi
```

*(Linux Tauri v2 desktop builds require Ubuntu 22.04+ / `libwebkit2gtk-4.1`; the Headless Hub runs on any Linux with Python 3.8+.)*

</details>

<details>
<summary><strong>Project Architecture &amp; Local Data Paths</strong></summary>

```text
server/     Pure Node 24 ESM core (zero runtime npm deps) + Python 3.8+ Headless Hub v2.0
web/        React 19 + TypeScript + ECharts dashboard UI
macos/      Native Swift menu bar + WKWebView app & self-contained DMG bundler
desktop/    Tauri v2 cross-platform (Windows / Linux) tray + WebView2 wrapper
hub/        One-command Linux systemd installer & Docker Compose deployment
tests/      Portable core, Hub v2 security/protocol & Client<->Hub E2E test suite
docs/media/ Public README logo, screenshots, demo GIF/MP4 & social preview
```

Local data locations:
- **macOS**: `~/Library/Application Support/TokenBoard/`
- **Windows**: `%APPDATA%\TokenBoard\`
- **Linux**: `~/.local/share/token-board/`

</details>

---

## License

[MIT](LICENSE)
