## Agent skills

### Issue tracker

Issues and specs are tracked as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical triage roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context repo (`GLOSSARY.md` and `docs/adr/` at the repo root, created lazily). See `docs/agents/domain.md`.

### Coding standards

Judgement-call review standards (glossary scope, React `<StrictMode>` ref hygiene, symmetric teardown, dev-only diagnostics). See `CODING_STANDARDS.md` during `/code-review`.

### Security architecture

Cryptographic handshake (`P256-MLKEM1024`), WS protocol v2, WebRTC media E2EE, and `SEC-001`–`SEC-026` threat model. See `docs/SECURITY.md` and `docs/THREAT_MODEL.md` before changing `src/crypto/`, `src/media/`, `shared/protocol.ts`, or `server/security.ts`.
