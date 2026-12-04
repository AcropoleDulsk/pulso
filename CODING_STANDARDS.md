# Coding Standards

Judgement-call standards for `/code-review` and maintainers. TypeScript strictness, formatting/build checks, and `GLOSSARY.md` enforcement live in `npm run typecheck` and `docs/docs-validation.test.ts` rather than here.

## Glossary Scope

- Enforce `GLOSSARY.md` canonical terms and `_Avoid_` lists on Portuguese user-facing copy (`src/i18n/locales/pt-br.ts`) and Portuguese documentation (`README.pt-BR.md`, `docs/*.md`, `docs/guides/pt-br/*.md`).
- Use standard English domain terms for TypeScript identifiers, WebSocket wire types (`host`, `guest`, `peer`, `call_signal`), and English test descriptions.

## React `<StrictMode>` & Sensitive Ref Hygiene

- Keep `useEffect` cleanup safe under `<StrictMode>` double-mount: every async operation (such as `deriveJoinAuthKey` or key-exchange steps) that reads a `ref` zeroed in cleanup must carry an effect-epoch or mount guard (`effectEpochRef`, `mountedRef`) so an aborted first mount cannot wipe or race the live second mount.
- Render `<App />` integration tests through `src/test/render.tsx` so `<StrictMode>` is exercised continuously during TDD.

## Symmetric Cryptographic Teardown

- Terminate media Workers (`worker.terminate()`) and zero sensitive keys/salts symmetrically across every exit path: local action (`endCall`, `leaveRoom`), remote WS teardown (`hangup`, `room_expired`), grace-window timeout, and fail-closed aborts (`mitm_blocked`, DTLS mismatch, counter exhaustion).

## Dev-Only Security Diagnostics

- Pass a structured, non-secret reason enum to fail-closed handlers (`triggerMitmBlocked(reason)`) and log diagnostics only behind `import.meta.env.DEV`.
- Keep invite secrets (`#k`), raw keys, SAS codes, and plaintext out of logs, error messages, and DOM attributes.
