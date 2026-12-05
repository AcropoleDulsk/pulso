# Host Quick-Start Guide — PULSO Tor & PULSO Local / Tunnel

[Português (BR)](../pt-br/host-quickstart.md) · [English](./host-quickstart.md) · [Español](../es/host-quickstart.md) · [简体中文](../zh-CN/host-quickstart.md)

This guide explains, in plain language with zero terminal commands required, how a **Host** downloads, opens, and safely stops **PULSO Tor** (**Tor Mode**) or **PULSO Local / Tunnel** (**Normal Mode**).

> [!TIP]
> Before opening any downloaded package, we recommend checking its cryptographic signature in the [Verification, Offline USB & Bridges Guide](./verification-offline-bridges.md).

---

## 1. Which desktop package should I download?

Official release files follow `pulso-tor-vX.Y.Z-<os>-<arch>.<ext>` and `pulso-local-vX.Y.Z-<os>-<arch>.<ext>` on the official Releases page (or alternate mirrors for **PULSO Tor**):

- **PULSO Tor** (**Tor Mode**): choose this when you want to publish a **Room** at an `.onion` address without exposing your IP address or leaving traces on disk. Supports text **Ephemeral Messages** only (no **Video Call**), and the **Guest** joins using **Tor Browser**.
- **PULSO Local / Tunnel** (**Normal Mode**): choose this when you are behind a home router or CGNAT and want to share a **Room** reachable in any standard web browser, with **Ephemeral Messages** and optional **Video Call**.

| Operating system | File to download |
| :--- | :--- |
| **macOS** (Apple Silicon `arm64` or Intel `x64`) | `.dmg` |
| **Windows** (`x64`) | `.exe` installer or portable `.zip` (no install) |
| **Linux** (`x64` or `arm64`) | `.AppImage` (portable) or `.deb` (Ubuntu/Debian) |

---

## 2. Opening v1 in 3 steps (without paid Apple/Microsoft certificates)

In v1, desktop builds do not yet include paid commercial Apple Developer or Microsoft Authenticode certificates. On **first launch**, your operating system shows a standard security prompt. Follow these 3 clicks—no terminal needed:

### macOS Sequoia (Gatekeeper)

PULSO `.dmg` builds are ad-hoc signed at build time so they run cleanly on Apple Silicon and Intel Macs. On first launch:

1. Open the `.dmg`, drag PULSO to **Applications** (or run directly from a USB drive), and double-click it. When the unidentified developer warning appears, click **OK** (or **Done**).
2. Open **System Settings** (Apple menu in the top-left corner) and go to **Privacy & Security**.
3. Scroll down to **Security**, click **Open Anyway** next to the PULSO notice, and confirm with Touch ID or your Mac passcode. From the second launch onward, it opens directly.

### Windows (SmartScreen)

You can run the `.exe` installer or unzip the portable `.zip` into any folder or USB drive and double-click `pulso-desktop.exe`:

1. Double-click the downloaded file. If **Microsoft Defender SmartScreen** displays *"Windows protected your PC"*, keep the window open.
2. Click the **More info** link right below the warning text.
3. Click the **Run anyway** button that appears at the bottom.

### Linux (`.AppImage` or `.deb`)

- **With `.AppImage` (no installation):** right-click the `.AppImage` file in your file manager > **Properties** > **Permissions** > check **Allow executing file as program** (or equivalent toggle), close Properties, and double-click to launch.
- **With `.deb` (Ubuntu / Debian / Mint):** double-click the `.deb` file to open your graphical software installer and click **Install**.

---

## 3. Running PULSO Tor (Tor Mode)

1. Open **PULSO Tor**. Before starting the **Instance**, pick a connection mode:
   - **Direct connection:** fast default for networks without censorship.
   - **Built-in Snowflake:** 1-click automatic censorship circumvention powered by `lyrebird`.
   - **Custom bridge:** paste private bridge lines obtained from the official channels in the [Verification, Offline USB & Bridges Guide](./verification-offline-bridges.md). Bridges stay in RAM and an ephemeral temp directory purged on exit.
2. Click **Start Tor Instance** and watch the human-readable progress (bridge IPs are never exposed).
   - If the network blocks direct Tor traffic and bootstrap stalls, a clear alert offers 1-click **Restart with Snowflake (anti-censorship)** or **Paste custom bridge**.
3. Once the `.onion` address is published, your default browser opens your **Room** at `127.0.0.1` automatically (or click **Open Room in browser**).
4. Create the **Room** and share the **Room Code** and `.onion` address with your **Guest** to open in **Tor Browser**. All **Ephemeral Messages** vanish when the **Room** is closed or the **Inactivity Timer** reaches zero.

---

## 4. Running PULSO Local / Tunnel (Normal Mode)

1. Open **PULSO Local / Tunnel**. The panel explains the tunnel trust model before exposing anything online:
   - The reverse tunnel is **opt-in**: nothing is exposed to the internet until you click **Start Instance with Tunnel**.
   - To keep the **Room** strictly on your local Wi-Fi/LAN, click **Start local only**.
2. When you start the Cloudflare tunnel, the **Instance** creates an `https://...trycloudflare.com` origin without registration or router port forwarding, and opens the **Room** in your default browser.
3. **Participant transparency:** both **Host** and **Guest** see a clear badge inside the **Room** noting that Cloudflare observes network metadata and IP addresses while **Ephemeral Messages** stay end-to-end encrypted in the browser (the key lives in the `#` URL fragment and is never sent to the server).
4. **Best-effort Video Call:** works automatically via STUN P2P when the network allows direct media. If a symmetric CGNAT or corporate firewall blocks direct video, text **Ephemeral Messages** continue uninterrupted; when needed, you can configure your own free RAM-only TURN server before starting the **Instance**, as described below.

### Why does PULSO Local / Tunnel not bundle a default public TURN server?

- **Bandwidth and relay cost:** unlike STUN (which only assists address discovery), a TURN relay forwards all real-time audio and video media packets whenever direct P2P fails, making an unauthenticated public relay unsustainable.
- **Preventing open-relay abuse:** any static TURN credentials embedded inside a public binary can be extracted and abused as an `open-relay` for unrelated traffic.
- **Zero phone-home policy:** the desktop app never contacts a central project server to fetch credentials or send telemetry. Any external TURN server is explicitly chosen by the **Host** and kept strictly in RAM for the active session.

### Recommended free TURN options (quotas and credential models)

| Service / option | Typical free quota | Supported credential model | Practical notes |
| :--- | :--- | :--- | :--- |
| **Cloudflare Realtime TURN** | **1,000 GB/month** free | Manual (`TURN username` + `TURN credential`) **or** on-demand ephemeral generation in RAM (`TURN Key ID` + `API Token`) | Pre-fills Cloudflare Anycast endpoints (`turn:turn.cloudflare.com:3478?transport=udp`, `turn:turn.cloudflare.com:3478?transport=tcp`, `turns:turn.cloudflare.com:5349?transport=tcp`). |
| **Metered / ExpressTURN** | Free monthly tier (e.g. ~50 GB/month depending on plan) | Static credentials (`TURN URLs`, `TURN username`, `TURN credential`) in RAM | Use the **Generic TURN (Metered / ExpressTURN)** preset with the `turn:` / `turns:` addresses from your dashboard. |
| **Self-hosted `coturn` (VPS / Always Free)** | Limited only by your VPS bandwidth (e.g. Oracle Cloud Always Free) | Shared secret (`TURN_SECRET`) generating HMAC-SHA1 ephemeral credentials | Full control over your relay; see setup details in the [Operator Guide](./operator-server.md). |

### Step-by-step: configuring a RAM-only free TURN preset in the desktop panel

1. Before starting the **Instance**, expand **Advanced options (RAM-only external TURN)** in **PULSO Local / Tunnel**.
2. Pick one of the options under **RAM-only TURN preset**:
   - **Cloudflare Realtime TURN (1,000 GB/month):** Cloudflare Anycast endpoints are pre-filled automatically. Choose a **Cloudflare credential mode**:
     - `Manual username & credential`: paste the `TURN username` and `TURN credential` generated in your Cloudflare dashboard.
     - `Generate on demand (TURN Key ID + API Token)`: enter your Realtime TURN `TURN Key ID` and `API Token`. In this mode, the app queries `rtc.live.cloudflare.com` strictly on demand when you click **Test TURN connectivity** or start the **Instance**—never in the background.
   - **Self-hosted coturn (TURN_SECRET):** enter your `TURN URLs` (e.g. `turn:turn.yourdomain.com:3478?transport=udp,turns:turn.yourdomain.com:5349?transport=tcp`) and your shared `TURN_SECRET`.
   - **Generic TURN (Metered / ExpressTURN):** enter the `TURN URLs`, `TURN username`, and `TURN credential` provided by your free TURN service.
3. **Strictly RAM-only:** all URLs, credentials, `TURN_SECRET`, `TURN Key ID`, and `API Token` remain strictly in RAM (never written to disk), pass via `stdin` to the local **Instance**, are torn down with the **Instance** when you click **Stop and purge trace**, and vanish completely when you close the desktop app.

### Testing TURN connectivity before opening the Room

Before clicking **Start Instance with Tunnel** (or **Start local only**), click **Test TURN connectivity** inside the advanced options section. The panel runs an on-demand WebRTC relay allocation probe (and in Cloudflare API mode, first fetches a short-lived ephemeral credential) and reports one of these outcomes:

- **Success (protocol and latency in `ms`):** confirms a relay candidate was allocated over `UDP`, `TCP`, or `TLS` (e.g. `UDP` or `TLS` in `X ms`). You are ready to start the **Instance**.
- **Malformed TURN URL:** verify every address uses a valid `turn:` or `turns:` scheme (no spaces, no `turn://`).
- **Authentication failure or invalid Cloudflare credentials:** check the entered `TURN credential`, `TURN_SECRET`, or `TURN Key ID` + `API Token`, and confirm the key has not expired or been revoked.
- **Timeout, firewall/NAT block, or Cloudflare API network error:** restrictive or corporate firewalls often block `UDP` port `3478`. Include a `turns:` `TLS` endpoint over `TCP` port `5349` or `443` (such as `turns:turn.cloudflare.com:5349?transport=tcp`) and verify internet connectivity.
- **WebRTC unavailable in the panel runtime:** if the desktop webview does not expose WebRTC at that moment, the panel reports that relay allocation cannot be tested there (without blocking you from starting the **Instance**).

### Understanding the External TURN transparency badge in the Room

- **Visible to both Host and Guest:** whenever a **Normal Mode** **Instance** runs with external TURN configured, the **Room** displays the **External TURN** badge in the header (with a neutral label such as `Cloudflare`, `Metered`, or `ExpressTURN` when recognized) and an explanatory notice inside the **Video Call** preview modal.
- **End-to-end encryption remains intact:** **Video Call** audio and video remain end-to-end encrypted in the browser between **Host** and **Guest**; the TURN relay operator only observes network metadata (IP addresses, timestamps, call duration, and packet volume), without accessing media content and without exposing full URLs, usernames, credentials, `TURN_SECRET`, or `API Token` to the UI or logs.
- **Without external TURN:** when the **Instance** uses default STUN P2P only, the **External TURN** badge is not shown.
- **Tor Mode never uses STUN/TURN:** **PULSO Tor** (**Tor Mode**) supports text **Ephemeral Messages** only, never runs a **Video Call**, never uses STUN or TURN, and never displays this badge.

---

## 5. System tray lifecycle and "Stop and purge trace"

- **Closing the window does not drop your Room:** while the **Instance** is active, closing the panel window minimizes it to the **system tray** (menu bar on macOS, notification area on Windows/Linux) so your **Room** stays online.
- **How to shut down and purge everything:** open the PULSO tray menu (labeled **Encerrar e purgar rastro** in v1 native tray menus) or click **Stop and purge trace** in the panel window. This closes active **Rooms**, stops Tor or the tunnel process tree, and deletes the temporary working directory under `os.tmpdir()`.

---

## 6. Zero phone-home policy (no background update checks)

No PULSO desktop distribution performs automatic background update checks:

- **PULSO Local / Tunnel:** includes an optional manual **Check for updates** button in the panel. Only when clicked does it make a single on-demand request and open the releases page in your browser (never auto-downloading or auto-installing).
- **PULSO Tor:** makes **zero clearnet requests**. The panel displays the installed app and embedded Tor versions with the official releases URL for you to check manually inside **Tor Browser** (or via mirrors described in the [Verification & Mirrors Guide](./verification-offline-bridges.md)).
