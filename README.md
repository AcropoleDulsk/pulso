<div align="center">

<img src="./docs/design/pulso-logo.jpg" alt="PULSO" width="120" />

# PULSO

**Ephemeral 1:1 end-to-end encrypted communication — no accounts, no database, zero trace.**

[![License: MIT](https://img.shields.io/badge/License-MIT-5B3DF5.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![E2EE](https://img.shields.io/badge/E2EE-P256--MLKEM1024%20%2B%20AES--256--GCM-0EA5E9)](#cryptographic-algorithms--pqc-e2ee)
[![Tor](https://img.shields.io/badge/Tor-Onion%20v3%20%2B%20lyrebird-7D4698?logo=torproject&logoColor=white)](./docs/tor-mode.md)
[![Languages](https://img.shields.io/badge/Languages-EN%20%7C%20PT--BR%20%7C%20ES%20%7C%20%E4%B8%AD%E6%96%87-1E293B)](#languages)

<p id="languages">
  <strong>English</strong> ·
  <a href="./README.pt-BR.md">Português (BR)</a> ·
  <a href="./README.es.md">Español</a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

</div>

---

**PULSO** is an open-source ephemeral 1:1 communication application designed for privacy-critical conversations. Two participants (**Host** and **Guest**) meet inside an isolated, strictly RAM-only **Room** identified by a short **Room Code** (`XXXX-XXXX`), protected by hybrid post-quantum end-to-end encryption (`P256-MLKEM1024` + `AES-256-GCM`), mandatory mutual **SAS Code** verification, optional application-encrypted WebRTC **Video Call** in **Normal Mode**, or text-only **Tor Mode** published directly as an ephemeral v3 `.onion` service.

---

## Screenshots

<p align="center">
  <img src="./docs/design/screenshot-home.png" alt="PULSO entry screen showing Room creation, invite input, and Normal/Tor mode selection" width="88%" />
</p>
<p align="center"><em>Entry screen — create or join a RAM-only Room via Normal Mode or Tor Mode.</em></p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/design/screenshot-room.png" alt="PULSO verified P256-MLKEM1024 ephemeral chat room with Inactivity Countdown" />
      <br />
      <em>Verified P256-MLKEM1024 Room with Ephemeral Messages and Inactivity Countdown.</em>
    </td>
    <td width="50%" align="center">
      <img src="./docs/design/screenshot-video-call.png" alt="PULSO Video Call with active Media E2EE via RTCRtpScriptTransform and DTLS-SRTP" />
      <br />
      <em>Video Call with Worker-isolated Media E2EE (<code>RTCRtpScriptTransform</code> + <code>AES-256-GCM</code>) and DTLS-SRTP verification.</em>
    </td>
  </tr>
</table>

---

## Features

- **Zero accounts, zero persistence, ephemeral by design:** No sign-up, no database, and no message history on disk. Rooms, **Ephemeral Messages**, and cryptographic keys live strictly in RAM and self-destruct when the **Inactivity Countdown** expires (default 1 hour) or when the **Host** leaves.
- **Hybrid Post-Quantum E2EE (`P256-MLKEM1024`) + SAS Hard Gate:** Keys are negotiated in 1 RTT between browsers using **`ECDH P-256`** + **`ML-KEM-1024`** (NIST FIPS 203 Category 5 via `@noble/post-quantum`), combined with **`SHA-384` / `HKDF-SHA384`** (NIST SP 800-227) and **`AES-256-GCM`**, bound to the mandatory `#k=` **Invite Secret** (never sent to the server) and a bilateral **SAS Code** Hard Gate before unlocking chat or video.
- **Fail-closed Video Call E2EE (`RTCRtpScriptTransform`):** In **Normal Mode**, audio, camera, and screen sharing are encrypted frame-by-frame inside a Dedicated Web Worker using `RTCRtpScriptTransform` + `AES-256-GCM` over DTLS-SRTP, with encrypted WebRTC signaling and active post-handshake DTLS certificate verification. Browsers without `RTCRtpScriptTransform` are blocked fail-closed.
- **Two operating modes:**
  - **Normal Mode:** Encrypted **Ephemeral Messages** plus optional peer-to-peer **Video Call** (audio, camera, screen sharing, layouts) over WebRTC with configurable STUN/TURN.
  - **Tor Mode:** Publishes the **Room** directly as an in-RAM v3 Onion Service (`ADD_ONION NEW:ED25519-V3 Flags=DiscardPK`) via a bundled C-Tor daemon and `lyrebird` pluggable transports (`Snowflake`, `obfs4`, `webtunnel`, `meek_lite`). **Video Call** is strictly blocked in **Tor Mode** to prevent IP/WebRTC leaks.
- **Anti-surveillance UX:** Automatic screen-shield blur curtain on focus loss, print/PDF blocking, optional session watermark, rotating in-RAM `HMAC-SHA256` origin hashing (zero raw IP logs), and zero background update checks (*zero phone-home*).
- **Multilingual & themeable UI:** Available in `English`, `Português (Brasil)`, `Español`, and `简体中文`, with Light and Dark themes.

---

## Cryptographic Algorithms & PQC E2EE

PULSO uses a defense-in-depth cryptographic architecture with no silent fallback to unencrypted modes (`WS_PROTOCOL_VERSION = 2`, suite `P256-MLKEM1024`). See [docs/SECURITY.md](./docs/SECURITY.md) for the full specification.

| Layer | Algorithms & Primitives | Security Guarantees |
| :--- | :--- | :--- |
| **Invite Authorization (Server-Blind)** | 256-bit CSPRNG `#k=` · `HKDF-SHA256` · 256-bit `challengeNonce` (15s TTL) · `HMAC-SHA256` | The server only sees `joinAuthKey`; `#k=` never leaves the client URL hash and is scrubbed via `history.replaceState`. |
| **Chat & Signaling Key Agreement** | **`ECDH P-256`** (`extractable: false`) + **`ML-KEM-1024`** (NIST FIPS 203 Category 5, pure TS, no WASM) | Hybrid PQ/T key exchange in 1 RTT; compatible with strict CSP and Tor Browser *Safer* level without WebAssembly. |
| **Combiner, KDF & Transcript Binding** | **NIST SP 800-227 / CFRG** · **`SHA-384`** · **`HKDF-SHA384`** · **`HMAC-SHA384`** | 128-bit post-quantum collision resistance; keys bound to `transcript_v2` with bilateral `key_confirm` and authenticated PQ/T re-keying on 30s reconnects. |
| **Ephemeral Chat & WebRTC Signaling** | **`AES-256-GCM`** (96-bit IV, max `2^31 - 1` ops/epoch) · monotonic `seq` + `AAD` | Separate keys per direction (`host-to-guest` / `guest-to-host`) and domain (`text` / `signal`); SDP, ICE, and DTLS fingerprints are hidden from the server. |
| **Mutual Authentication (SAS Hard Gate)** | 48-bit **`HKDF-SHA384`** (12 hex chars `XXXX-XXXX-XXXX`) + **`HMAC-SHA384`** (`sas_confirm`) | Composer and **Video Call** remain locked until both participants confirm the **SAS Code**; rejection immediately purges keys and enters `mitm_blocked`. |
| **Video Call Media Frames** | **`RTCRtpScriptTransform`** (Dedicated Web Worker) · **`AES-256-GCM`** · **`HKDF-SHA384`** | 4 independent directional media keys + 12-byte `mediaSalt` per `(callId, keyGeneration)`, RFC 9605-style 24-byte trailer (`VP8`, `VP9`, `Opus`, `AV1`, `H.264`), and 128-frame anti-replay window. |
| **Transport & DTLS Verification** | **DTLS-SRTP** · `a=fingerprint:sha-256` (RFC 8122/8827) · active `RTCDtlsTransport` check | Rejects SDES/MD5/SHA-1; validates remote leaf certificate `SHA-256` digest after handshake; media stays encrypted even over untrusted TURN relays. |

---

## Ephemeral Lifecycle & Zero-Trace Guarantees

Every piece of data in PULSO is designed to vanish cleanly once a conversation ends:

- **In-RAM Room state & automatic self-destruction:** No accounts, no database, and no disk history. Each **Room** is governed by a visible **Inactivity Countdown** (default `3600000 ms` / 1 hour) and a 24-hour hard TTL; expiration, **Host** departure, or SAS rejection immediately purges all **Ephemeral Messages** and room credentials (`joinAuthKey`, single-use 256-bit `sessionToken`).
- **Browser memory hygiene:** Immediately upon reading `#k=`, `history.replaceState` removes the room code and secret from the address bar. Temporary key material and buffers (`mlkemDk`, `mlkemSeed`, `mlkemSs`, `ecdhBytes`, `ssHybrid`, `mediaSalt`, plaintext/ciphertext buffers) are overwritten with `.fill(0)` in `finally` blocks, the **Guest** discards `#k=` after `Epoch 0`, and ending a **Video Call** calls `worker.terminate()`. *(Note: per [docs/SECURITY.md](./docs/SECURITY.md), JavaScript garbage collectors may temporarily retain transient heap copies in unprivileged browser memory.)*
- **Zero raw IP logs & ephemeral Tor artifacts:** `Fastify` request logging is disabled (`logger: false`), rate limiting hashes origin IPs with an hourly-rotating in-RAM `HMAC-SHA256` key, and **Tor Mode** creates an ephemeral `ADD_ONION NEW:ED25519-V3 Flags=DiscardPK` service using a `0700` directory under `os.tmpdir()` (`pulso-tor-*`) wiped on startup and exit (including via **Stop and purge trace** in the desktop tray).

---

## Official Distributions

Choose the distribution that matches your network environment and threat model:

| Distribution | Audience | How it works | Guide |
| :--- | :--- | :--- | :--- |
| **PULSO Tor** | **Host** under censorship or surveillance | Zero-trace **Tauri v2** desktop app + Node.js SEA sidecar with embedded `tor` + `lyrebird` (bridges & `os.tmpdir()` purge), opening the **Room** in your default browser | [Host Quickstart](./docs/guides/en/host-quickstart.md) · [Verification & Bridges](./docs/guides/en/verification-offline-bridges.md) |
| **PULSO Local / Tunnel** | **Host** behind CGNAT or home firewall | Same **Tauri v2** desktop shell running **Normal Mode** with opt-in `cloudflared` reverse tunnel (`https://` + `wss://`), transparency badge, and best-effort **Video Call** | [Host Quickstart](./docs/guides/en/host-quickstart.md) |
| **PULSO Server** | **Operator** on a VPS or PaaS | Hardened multi-arch `distroless` container (`linux/amd64`, `linux/arm64`), `docker-compose.yml` (minimal or Caddy zero-log TLS + `coturn`), and 1-click templates | [Operator Guide](./docs/guides/en/operator-server.md) |

> Full documentation index in all 4 languages: [docs/guides/README.md](./docs/guides/README.md).

---

## Getting Started (How to Start & Use)

### 1. Host Desktop App (No Terminal Required)

1. Download **PULSO Tor** or **PULSO Local / Tunnel** for macOS (`.dmg`), Windows (`.exe` / portable `.zip`), or Linux (`.AppImage` / `.deb`) from [GitHub Releases](https://github.com/gugaucb/pulso/releases).
2. Verify `SHA256SUMS` and `SHA256SUMS.asc` (or follow the 3-step v1 Gatekeeper / SmartScreen instructions for ad-hoc builds) in [Host Quickstart](./docs/guides/en/host-quickstart.md) and [Verification, Offline USB & Bridges](./docs/guides/en/verification-offline-bridges.md).
3. Launch the app:
   - **PULSO Tor:** Select *Direct*, built-in *Snowflake*, or paste private bridges (held only in RAM/`os.tmpdir()`), wait for `.onion` readiness, and click **Open Room in Browser**.
   - **PULSO Local / Tunnel:** Click **Start Instance with Tunnel** (opt-in) to generate a public `https://*.trycloudflare.com` invite link and open the **Room** in your browser.
4. When finished, click **Stop and purge trace** in the control window or system tray to terminate all child processes and wipe temporary files.

### 2. Operator Self-Hosting (Docker & 1-Click PaaS)

Copy the environment template and start either the minimal profile (behind an existing reverse proxy) or the full production stack (**Caddy** automatic TLS with zero access logs + hardened **`coturn`** TURN server):

```bash
cp deploy/.env.example deploy/.env
# Edit deploy/.env (set PULSO_DOMAIN and generate TURN_SECRET with `openssl rand -hex 32`)

# Minimal profile (binds strictly to 127.0.0.1:3001)
docker compose -f deploy/docker-compose.yml up -d

# Full profile (PULSO + Caddy TLS + coturn TURN)
docker compose -f deploy/docker-compose.yml --profile full up -d
```

Official 1-click deployment templates are also included for:
- **Coolify:** [deploy/coolify/docker-compose.yml](./deploy/coolify/docker-compose.yml)
- **Portainer.io:** [deploy/portainer/templates.json](./deploy/portainer/templates.json)
- **Render:** [render.yaml](./render.yaml)
- **Fly.io:** [fly.toml](./fly.toml)

See [Operator Guide](./docs/guides/en/operator-server.md) for firewall ports (`80/tcp`, `443/tcp+udp`, `3478/tcp+udp`, `49160-49300/udp`), `TRUST_PROXY`, and external TURN configuration on HTTP-only PaaS.

### 3. Local Development from Source

**Prerequisites:**
- **Node.js `22+`** and **npm**
- *(Optional, only to compile the native Tauri desktop shell)* **Rust** (`1.83+`) and platform Tauri system dependencies

**Install and run Normal Mode (development):**

```bash
git clone https://github.com/gugaucb/pulso.git
cd pulso
npm install
npm run dev
```

`npm run dev` starts the Fastify + WebSocket backend on `http://127.0.0.1:3001` and the Vite dev server on `http://localhost:5173` (proxying `/ws`, `/api`, and `/healthz`).

**Run Tor Mode locally from source:**

```bash
npm run build
node scripts/fetch-tor-bundle.mjs
npm run start:tor
```

> Already have `tor` installed on your system? Point directly to it: `PULSO_TOR_BIN=/path/to/tor npm run start:tor`. See [docs/tor-mode.md](./docs/tor-mode.md) for details.

**Common build & verification scripts:**

| Command | Description |
| :--- | :--- |
| `npm run build` | Typechecks client & server, builds Vite SPA (`dist/`), and bundles server (`dist/server/`) |
| `npm run build:desktop-ui` | Builds the compact Tauri control panel UI (`dist-desktop/`) |
| `npm run build:sidecar` | Bundles and builds the Node.js SEA sidecar binary (`scripts/build-sidecar.mjs`) |
| `npm start` | Runs the production Normal Mode server (`node dist/server/index.js`) |
| `npm test` | Runs the Vitest unit and integration test suite |
| `npm run test:e2e` | Runs Playwright end-to-end browser tests |

### 4. How to Use a Room

1. **Create a Room:** Open the web interface (or let the desktop app open `127.0.0.1`), enter an optional temporary display name, choose **Normal Mode** or **Tor Mode** (locked automatically when launched via `PULSO Tor`), and click **Create new room**.
2. **Invite the Guest:** Share the full invite link (`/?room=XXXX-XXXX#k=...`) or compact invite (`XXXX-XXXX.<secret>`) over a trusted channel — `#k=` is mandatory (`invalid_invite` rejects bare room codes) and never leaves the client. In **Tor Mode**, share the `.onion` invite for the **Guest** to open in Tor Browser.
3. **Confirm the SAS Code (Hard Gate):** Both participants compare the 12-character **SAS Code** over an independent channel and click **Codes match**. Sending **Ephemeral Messages** or starting a **Video Call** stays blocked until bilateral confirmation completes.
4. **Communicate & Purge:** Exchange PQ/T-encrypted **Ephemeral Messages** (and start a **Video Call** with Worker-isolated `RTCRtpScriptTransform` E2EE in **Normal Mode** after previewing local devices). Activity resets or manually renewing the **Inactivity Countdown** keeps the **Room** alive; leaving, closing the desktop **Instance** via **Stop and purge trace**, or letting the countdown reach zero purges all **Room** state from RAM and wipes temporary files.

---

## Security, Privacy & Threat Model

- **End-to-end encrypted payloads:** Messages are encrypted in the browser (`Web Crypto API`); the relay server only forwards opaque ciphertexts and enforces the strict 1:1 (2-participant) limit.
- **No raw IP logs or persistent storage:** `Fastify` request logging is disabled, `SecurityManager` hashes origin IPs with an in-RAM HMAC-SHA256 key rotated hourly, and **Tor Mode** stores ephemeral `torrc`/cookie artifacts exclusively in a `0700` directory under `os.tmpdir()` (`pulso-tor-*`) deleted on exit and startup.
- **Transparent network intermediary notice:** In **PULSO Local / Tunnel**, both **Participants** see an explicit banner stating that Cloudflare observes network metadata/IPs for the reverse tunnel while **Ephemeral Messages** remain end-to-end encrypted.
- **Zero phone-home:** Neither desktop distribution polls update servers in the background (`PULSO Tor` never issues clearnet requests; `PULSO Local / Tunnel` checks releases only on manual click).

---

## Architecture & Tech Stack

```text
.
├── src/                  # React 19 SPA, Web Crypto E2EE, WebRTC MediaPort, Desktop Panel UI
├── server/               # Fastify 5 + @fastify/websocket relay, RoomStore, TorController, CloudflaredAdapter, sidecar
├── shared/               # Shared protocol contracts, runtime sanitization, Room Code helpers
├── src-tauri/            # Tauri v2 desktop shell (tray icon, process-group cleanup, tor/local flavors)
├── deploy/               # Docker Compose (minimal + Caddy/coturn full), Caddyfile, Coolify & Portainer templates
├── scripts/              # fetch-tor-bundle, fetch-cloudflared, build-sidecar (Node SEA), release & mirror scripts
├── docs/                 # Technical architecture (tor-mode.md) and multilingual guides (pt-br, en, es, zh-CN)
├── Dockerfile            # Hardened multi-stage distroless nonroot image (UID 65532)
├── render.yaml           # 1-click Render Blueprint
└── fly.toml              # 1-click Fly.io configuration
```

**Core stack:** TypeScript · React 19 · Vite 6 · Tailwind CSS 4 · Fastify 5 · `@fastify/websocket` · Web Crypto API · `@noble/post-quantum` (`ML-KEM-1024`) · WebRTC (`RTCRtpScriptTransform`) · C-Tor + `lyrebird` · `cloudflared` · Tauri v2 · Node.js 22 LTS SEA · Docker Distroless · Caddy · `coturn` · Vitest · Playwright.

---

## Configuration Reference

All server variables are optional for local development (see [deploy/.env.example](./deploy/.env.example) for a ready-to-copy template):

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `3001` / `0.0.0.0` | HTTP/WebSocket bind port and interface (`127.0.0.1` in desktop/Tor mode) |
| `TRUST_PROXY` | `false` | Enable (`true`, `1`, or hop count) behind Caddy/reverse proxies for per-participant rate limits |
| `STUN_URLS` | Google STUN | Comma-separated STUN URLs (`""` disables STUN) |
| `TURN_URLS` | *(unset)* | Comma-separated TURN/TURNS URLs for symmetric NAT traversal in **Normal Mode** |
| `TURN_SECRET` / `TURN_TTL_SECONDS` | *(unset)* / `3600` | Shared HMAC-SHA1 secret with `coturn` (`use-auth-secret`) for ephemeral TURN credentials |
| `PULSO_INACTIVITY_MS` | `3600000` (1h) | **Inactivity Countdown** duration before automatic **Room** purge |
| `PULSO_GRACE_WINDOW_MS` | `30000` (30s) | Reconnection grace window on transient disconnects |
| `PULSO_MAX_ROOMS` | `1000` | Maximum concurrent **Rooms** held in RAM |
| `PULSO_TOR_BIN` | *(auto)* | Explicit path to `tor` executable (overrides `.tor-bin/` and `PATH`) |
| `PULSO_CLOUDFLARED_BIN` | *(auto)* | Explicit path to `cloudflared` executable |

---

## Contributing

Contributions are welcome!

1. Fork [gugaucb/pulso](https://github.com/gugaucb/pulso) and create a feature branch.
2. Follow the canonical domain vocabulary in [GLOSSARY.md](./GLOSSARY.md) when updating UI copy or documentation.
3. Add or update tests alongside your changes and verify before opening a pull request:
   ```bash
   npm run build && npm test
   ```

## Security

See [docs/SECURITY.md](./docs/SECURITY.md) and [docs/THREAT_MODEL.md](./docs/THREAT_MODEL.md) for the cryptographic architecture (`P256-MLKEM1024`, `RTCRtpScriptTransform`, SAS Hard Gate, and DTLS verification) and threat model.

Please **do not** report security vulnerabilities in public GitHub issues. Report suspected vulnerabilities privately through [GitHub Security Advisories](https://github.com/gugaucb/pulso/security/advisories) so maintainers can investigate and coordinate a fix before disclosure.

## Research Nature & Disclaimer

This project was developed for academic and research purposes in information security and applied cryptography by a Bachelor of Computer Science. **PULSO** and any source code, binary distribution, or derivative application are provided **"as is"**, without warranty of any kind, express or implied. The authors and contributors assume **no responsibility or liability** for the use of this project, third-party deployments, or any direct or indirect damages, losses, or misuse arising from the operation of this software or any derivative works.

## License

Licensed under the [MIT License](./LICENSE).
