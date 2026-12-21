# MCP login, phases 1 and 2: shared contract for parallel work

Source plan: `plan/MCP-LOGIN.md`. Package: `packages/guardian-agent-mcp` (ESM, Node >= 20, deps: `@modelcontextprotocol/sdk`, `viem`, `zod` only; add NO new dependencies). Tests live in the repo root `tests/` and run with `node --test`. Branch `feat/mcp-login`; do not commit, do not touch `main`.

Server pairing routes (phase 3) do NOT exist yet. Phase 1 and 2 must work and be tested against injected fakes. When the server returns 404/501 for pairing, login reports `pairing_unavailable` clearly.

Only the owner of each file edits it. Nobody except the integrator edits `packages/guardian-agent-mcp/package.json`.

## File ownership

| File | Owner |
| --- | --- |
| `src/secret-store.mjs`, `src/profile.mjs`, `tests/agent-mcp-profile.test.mjs` | Agent A (storage) |
| `src/connection.mjs`, `src/cli.mjs`, `src/mcp.mjs`, `tests/agent-mcp.test.mjs` | Agent B (server and CLI) |
| `src/installer.mjs`, `tests/agent-mcp-installer.test.mjs`, package `README.md`, `docs/agent-integration.md` | Agent C (installer and docs) |
| `src/pairing.mjs`, `tests/agent-mcp-pairing.test.mjs` | Agent D (pairing client) |

## Constants

`DEFAULT_ORIGIN = "https://guardian-verifier.abbasbhp787.workers.dev"` (exported from `src/profile.mjs`). The origin comes only from the CLI flag `--origin`, env `GUARDIAN_URL`, or the default. Never from a tool argument, invoice or chat text. Must be `https:` except loopback (`localhost`, `127.0.0.1`, `[::1]`), no path, no credentials.

## A. `src/secret-store.mjs` and `src/profile.mjs`

```js
// secret-store.mjs
export function createSecretStore({ platform = process.platform, env = process.env, exec, memoryOnly = false } = {})
// -> { kind: "keychain" | "dpapi" | "libsecret" | "memory",
//      persistent: boolean,
//      async get(name) -> string | null,
//      async set(name, value) -> void,
//      async delete(name) -> void }
```

- No native dependencies. macOS: `security` CLI (never put the secret on a command line: pass via stdin or `-w` prompt avoidance as the tool allows; if a secret would appear in an argv list, use another approach). Windows: DPAPI (`System.Security.Cryptography.ProtectedData`, CurrentUser scope) through PowerShell with the secret on stdin, ciphertext stored in a file under the profile directory with user-only permissions. Linux: `secret-tool` (libsecret) with the secret on stdin.
- If the platform store is unavailable, return `kind: "memory"`, `persistent: false` (session only). NEVER silently write plaintext to disk. `exec` is injectable for tests.
- `get` returns null when absent. Errors never include the secret.

```js
// profile.mjs
export const DEFAULT_ORIGIN
export function defaultProfileDir({ platform, env, home })   // %APPDATA%\guardian-agent-mcp, ~/Library/Application Support/guardian-agent-mcp, $XDG_CONFIG_HOME or ~/.config/guardian-agent-mcp
export function normalizeOrigin(value) -> string             // throws on invalid/untrusted shape
export function createProfileStore({ origin = DEFAULT_ORIGIN, dir, secretStore, now = Date.now } = {})
// -> {
//   origin, storageKind, persistent,
//   async read() -> Profile | null,              // metadata only, never secrets
//   async update(mutator) -> Profile,            // mutator(current|null) -> next; serialized across processes by a lock file (O_EXCL, stale lock recovery, timeout); atomic write (temp + rename), mode 0600
//   async clear({ keepSigner = true } = {}) -> void,
//   async getSecret(name) / setSecret(name, value) / deleteSecret(name),   // name in "agent-key" | "credential"
//   async ensureSigner() -> { address, created },  // reuse existing "agent-key"; generate a new key (viem generatePrivateKey) ONLY if none exists AND the store is readable; if a stored key exists but cannot be read, THROW signer_unavailable and never replace it
//   async getAccount() -> viem account | null      // from "agent-key"
// }
```

Profile metadata (one file per origin, name derived from a hash of the normalized origin so staging and production never mix):

```json
{
  "version": 1,
  "state": "signed_out | pending | connected",
  "origin": "https://...",
  "chainId": 400,
  "vault": "0x...", "mandateId": "2", "signer": "0x...",
  "scopes": ["status", "proposals", "payments"],
  "credentialId": "...", "expiresAt": "ISO",
  "pending": { "attemptId": "...", "humanCode": "ABCD-1234", "verificationUrl": "https://...", "expiresAt": "ISO", "intervalSeconds": 5 },
  "updatedAt": "ISO"
}
```

The credential token (`gak_...`) and agent private key live only in the secret store, never in this file. `update` must prevent a stale process from restoring a logged-out credential (re-read inside the lock; mutator sees the latest state). Reject unknown `version`. Validate every field shape on read; corrupt file -> treated as signed-out with a `corrupt` flag, never crash the server.

## B. `src/connection.mjs`, `src/cli.mjs`, `src/mcp.mjs`

```js
// connection.mjs
export function createConnectionManager({ env, profileStore, pairing, createAgent, now, openBrowser, log })
// -> {
//   async resolve() -> { mode: "legacy" | "profile" | "signed_out", agent?: GuardianAgent, status: {...} },
//   async login({ scopes, deviceLabel, openBrowser: boolean }) -> LoginResult,
//   async status() -> StatusResult,
//   async logout() -> LogoutResult,
// }
```

Rules:

1. Legacy mode: if ALL of `GUARDIAN_URL`, `GUARDIAN_VAULT`, `GUARDIAN_CREDENTIAL` and a key (`GUARDIAN_AGENT_KEY` or `GUARDIAN_AGENT_KEY_FILE`) are set, behave exactly as today (existing tests must still pass, `createGuardianAgent` from `client.mjs` unchanged). If SOME but not all are set, fail with a clear error naming the missing variables. Legacy never silently falls back to a profile and never switches vault/origin.
2. No legacy variables and no connected profile: start in `signed_out` mode. No browser, no key generation, no network call at startup or tool discovery.
3. `resolve()` is called per tool call (so login takes effect without restart). It validates expiry locally. A profile whose `expiresAt` has passed reports `expired`.
4. `login`: only an explicit call (MCP tool `guardian_login` or CLI `login`) may generate a signer (`profileStore.ensureSigner()`), call `pairing.start`, and (CLI or explicit flag only) open a browser. It returns promptly with `{ state: "pending", verificationUrl, humanCode, signer, expiresAt }`, then polls `pairing.exchange` in the background inside the local process with bounded backoff honoring `slow_down`, stops on denied/expired/cancel/process exit, reuses a pending attempt on a second login call, and on success stores the credential token via `profileStore.setSecret("credential", ...)` and metadata via `profileStore.update`. If pairing responds 404/501 -> `{ error: "pairing_unavailable", message }`. If secret storage is memory-only, include `storageWarning` in the result and status, and say the signer must be re-paired after restart.
5. `status`: never prints secrets. Fields: `state`, `mode`, `origin`, `vault`, `chainId`, `mandateId`, `signer`, `scopes`, `expiresAt`, `storage` ("keychain" etc, `persistent`), plus `live` validation result from `pairing.connection` (GET /api/v1/agent/connection) when connected and reachable (offline -> `live: "unreachable"`, not an error).
6. `logout`: revokes only this installation's credential (`pairing.disconnect`), clears cached credential and metadata state, keeps the signer key. If offline: disable local use immediately, report `remoteRevocation: "pending"`. State clearly that on-chain mandate revocation is a separate owner action. Idempotent.
7. Never generate a replacement key when an existing one cannot be unlocked. Never queue or replay a payment that was interrupted by sign-in.

`mcp.mjs`: change `createGuardianMcpServer` to accept `{ connection, version }` (keep accepting the old `{ agent, version }` for backward compatibility with existing tests and wrap it as a legacy connection). Register a STABLE tool list always: the existing six tools plus `guardian_login`, `guardian_status`, `guardian_logout`. Existing tools resolve the connection per call; when signed out they return a structured, non-throwing result `{ error: "login_required", message: "Call guardian_login first." }` with `isError: true`. Tool arguments can never set origin, vault, credential, key or backend URL. Stdout carries only MCP messages; diagnostics go to stderr, never containing secrets.

`cli.mjs`: sub-commands

| Command | Behavior |
| --- | --- |
| (none) or `serve` | stdio MCP server (current behavior preserved for legacy env; signed-out mode otherwise) |
| `login [--origin URL] [--scopes status,proposals,payments] [--no-browser]` | prints the pairing link and code to stdout (this is a terminal, not MCP), offers to open the browser only when interactive and not `--no-browser`, waits for the result with a progress line |
| `status` | prints status (human readable; `--json` for JSON) |
| `logout` | as above |
| `install` / `uninstall` | delegates to `installer.mjs` (see Agent C API), preview the diff first, require `--yes` or an interactive confirm to write |
| `--help`, `--version` | usage text |

Use lazy `import()` for installer/pairing/profile so each module can be tested alone.

## C. `src/installer.mjs`

```js
export const HARNESSES  // [{ id, name, scopes: ["personal","project"], format }]  ids: "claude-code", "cursor", "kiro", "codex" (research each client's REAL config location and format; pin exactly what you verify from official docs, and mark anything you could not verify)
export function planInstall({ harness, scope, cwd, home, platform, packageSpec = "guardian-agent-mcp@<version>", readFile, exists }) 
// -> { harness, scope, path, existed, before, after, changed, diff, warnings }
export function planRemoval({ harness, scope, ... }) // same shape
export async function applyPlan(plan, { writeFile, mkdir, copyFile }) // writes a .bak copy first, merges only the "guardian" entry, preserves unrelated servers and key order, atomic write
export function detectHarnesses({ cwd, home, platform, exists }) -> [{ id, scopes found }]
```

- Merge only Guardian's entry (`command: "npx"`, `args: ["-y", "<packageSpec>", "serve"]`). Preserve everything else byte-for-byte where practical (JSON: parse and re-serialize with detected indent; TOML for Codex: a careful text-level merge of the `[mcp_servers.guardian]` table, or document if unsupported).
- Default recommendation is personal scope. Warn when choosing project scope that an untrusted repo could choose the signer/backend.
- Never auto-run on package install (no postinstall). Never write anything without `applyPlan`. Handle missing file (create), invalid JSON (refuse with a clear message, do not overwrite), and duplicates.
- Docs: update package `README.md` and `docs/agent-integration.md` with the new flow: install, `login`, `status`, `logout`, signed-out mode, legacy env compatibility, security notes (what is stored where, session-only warning, trusted-origin rule, workstation trust boundary, `guardian_logout` does not revoke the on-chain mandate), manual config for each verified harness, and a clear note that server-side pairing arrives in a later phase (login reports `pairing_unavailable` until the server supports it). Keep claims accurate.

## D. `src/pairing.mjs`

Client for the planned routes (phase 3). Injectable `fetch`, 15 s timeouts, `Accept: application/json`, no cookies, refuses redirects to another origin, never logs bodies containing secrets.

```js
export function createPairingClient({ origin, fetch = globalThis.fetch, version })
// -> {
//   async start({ signer, deviceLabel, scopes }) -> { deviceCode, humanCode, verificationUrl, expiresAt, intervalSeconds }
//        POST /api/mcp/pair/start  body { signer, deviceLabel(sanitized, <=64 chars, no control chars), scopes }
//        verificationUrl MUST be same-origin as `origin` and https (or loopback http); otherwise throw `untrusted_verification_url`.
//   async exchange({ deviceCode, signer, signChallenge }) -> { status: "pending" | "slow_down" | "denied" | "expired" | "consumed" | "approved", credential?, vault?, chainId?, mandateId?, scopes?, credentialId?, expiresAt?, intervalSeconds? }
//        POST /api/mcp/pair/exchange. If the server answers { status:"challenge", challenge: { message, ... } }, call signChallenge(challenge) (supplied by the caller, signs ONLY that purpose-specific message with the local signer) and POST again with { deviceCode, signature }.
//   async connection({ credential }) -> { vault, chainId, mandateId, signer, scopes, expiresAt, status }       GET  /api/v1/agent/connection (Bearer)
//   async disconnect({ credential }) -> { revoked: boolean }                                                   POST /api/v1/agent/disconnect (Bearer)
// }
// errors: class PairingError extends Error { code, status }  codes include pairing_unavailable (404/501), rate_limited (429 with retryAfter), network, invalid_response, untrusted_verification_url
```

- Validate every response shape (zod). Treat unknown statuses as errors. Never put `deviceCode` or the credential in URLs or error messages.
- Export `buildPairingProofMessage` ONLY if you design one; otherwise accept the server-provided challenge verbatim and document that the server contract for phase 3 is: server sends `{status:"challenge", challenge:{message}}`, client signs `challenge.message` with `personal_sign` semantics (viem `account.signMessage`). Write this contract in a header comment of `pairing.mjs`.
