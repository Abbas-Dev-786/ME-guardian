# Guardian MCP — install once, sign in through the browser, work from the agent

**Plan only · Local stdio MCP · Browser authorization · Local payment signing**

Implement on **`feat/mcp-login`**, never directly on `main`. This planning branch was created from `main` at `7214744`. Run `git status --short --branch` before editing. Switch to the existing feature branch or, in a fresh checkout where it does not exist locally or remotely, create it with `git switch -c feat/mcp-login origin/main`. Deliver through a pull request. The ME Pass work on `feat/me-pass` can ship independently.

## What the user should experience

1. Add **Guardian** to a coding harness. No vault address, API token, private key or project-specific environment file is required.
2. Ask **“Connect Guardian.”** The agent returns a short-lived link to Guardian's website and a pairing code. The user opens the link, checks the code, connects the owner wallet, chooses a vault and approves the named local signer, permissions and expiry.
3. Return to the same conversation. Ask **“Which vault am I connected to?”** The agent shows the verified vault, network, permissions and expiry. No restart or copying a token.
4. Ask **“Read invoices/INV-42.txt and show me the proposed payment.”** The harness reads the file with its own workspace permissions. Guardian shows the supplier, proposed and approved addresses, amount, asset, invoice reference and any issues. Reading a file never initiates a payment.
5. Ask **“Pay that invoice and show me the receipt.”** The local MCP checks the saved proposal and current permissions, signs with the local agent key and reports the outcome. A hold links directly to owner review. A refusal explains why. A confirmed payment links to the verifier.
6. Restart the harness tomorrow. The connection works until it expires, is revoked or the mandate changes. **“Disconnect Guardian”** revokes this installation's access without deleting the enrolled signer.

**Success criterion:** A new user can complete this sequence from a supported harness without ever handling a Guardian credential or agent private key. The owner still authorizes setup and privileged changes in a trusted wallet. An existing vault with a different signer requires an explicit choice in step 2.

## Design decision

Keep the existing npm package and stdio transport. The local process handles browser pairing, secret storage and signing. Guardian's server handles owner consent, credential issuance, vault policy and receipts. This gives users the install-and-login experience they want while preserving the current signing model.

[Context7's OAuth flow](https://context7.com/docs/howto/oauth) uses remote HTTP. The [MCP authorization specification](https://modelcontextprotocol.io/specification/latest/basic/authorization) distinguishes HTTP authorization from stdio. For this release, use an application-level pairing flow informed by [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628.html). Users initiate it with a Guardian tool or CLI command. Do not promise a harness-native OAuth button, a hosted MCP endpoint or universal client support.

## Phase 1 — Install and discover tools before login

**First pull request.** Make the package usable on a clean machine before building any authorization endpoints.

- [ ] In `packages/guardian-agent-mcp/src/cli.mjs`, start the MCP server in signed-out mode when no configuration is present. Do not launch a browser, generate a signer or make a network call just because a harness discovers tools.
- [ ] Preserve the complete legacy environment configuration for existing installations. Fail clearly on partial or conflicting credentials. Never silently switch an existing client to another vault or origin.
- [ ] In `src/mcp.mjs`, register a stable tool list. Resolve the current connection per call so clients that cache tool lists work immediately after login. Keep stdout exclusively for MCP messages.
- [ ] Add `guardian_login`, `guardian_status` and `guardian_logout`. Protected tools return a structured `login_required` result when disconnected. Never queue or automatically replay an interrupted payment after sign-in.
- [ ] Add matching CLI commands `login`, `status` and `logout` for terminals and harnesses with limited link support. The CLI and MCP must use the same profile store. Only the explicit login command may offer to open a browser.
- [ ] Provide an installer that detects supported harnesses, previews the exact config diff, lets the user choose personal or project scope, merges only Guardian's entry and supports removal. Preserve unrelated servers. Never auto-edit configs during package installation. Ship a manual fallback first.

**Target manual configuration** for clients using `mcpServers`. Replace `<released-version>` with the published version containing this feature. Today's 3.0.0 still requires secrets at startup.

```json
{
  "mcpServers": {
    "guardian": {
      "command": "npx",
      "args": ["-y", "guardian-agent-mcp@<released-version>", "serve"]
    }
  }
}
```

Keep the existing no-argument launch working. Publish tested setup instructions for Codex, Claude Code, Cursor and Kiro using each client's actual configuration format. Pin the tested release. Prefer personal configuration so an untrusted repository cannot choose a signer, backend or credential store.

**Done when** a clean-profile stdio client lists tools, gets a useful logged-out response and stays connected. Existing environment-based clients still pass their tests.

## Phase 2 — Local signer and profile

- [ ] Add `src/profile.mjs` and `src/secret-store.mjs`. On explicit login, generate a dedicated agent key locally using the existing account library, or reuse a previously enrolled local signer. Never generate a replacement automatically when a key cannot be unlocked.
- [ ] Use an OS-backed credential store on supported machines. Keep only non-secret metadata in the user's application data directory. No secrets in the workspace, harness config, chat, tool arguments, browser, telemetry, command history or logs. If secure storage is unavailable, offer session-only access with a clear warning about signer recovery or the existing operator-managed key-file mode. Never silently write plaintext.
- [ ] Bind the profile to the trusted Guardian origin, chain, vault, mandate ID, signer, scopes, credential ID and expiry. Use one explicit active vault per profile. Separate staging from production. Changing vault or expanding permissions requires fresh consent. Never accept an arbitrary backend URL from a prompt or invoice.
- [ ] Serialize profile updates across multiple MCP processes. Reload the connection before privileged calls. Prevent a stale process from restoring a logged-out credential. Treat same-user shell access as a trust boundary and document that a compromised workstation can misuse a locally authorized signer.

**Done when** restarting the harness reuses the correct signer, concurrent sessions cannot mix profiles and no secret appears in the captured MCP transcript.

## Phase 3 — Browser pairing and consent

**Proposed routes.** Reuse `web/server/agents/credentials.mjs`, `owner-credentials.mjs`, `v1.mjs`, `web/server/vaults/access.mjs` and the existing owner session. Keep new routes behind a disabled-by-default runtime flag until staging passes.

| Route | Responsibility |
| --- | --- |
| `POST /api/mcp/pair/start` | Accept the public signer address, sanitized device label and requested scopes. Return a private device code to the local process, a human code, trusted verification URL, expiry and polling interval. |
| `/connect/mcp` | Browser page for entering or comparing the human code, wallet sign-in, vault selection, enrollment and consent. A link visit alone grants nothing. |
| `POST /api/owner/mcp/decision` | Require the verified owner session, expected origin and vault ownership. Record a specific approval or denial. Never return a bearer token to the page. |
| `POST /api/mcp/pair/exchange` | Authenticate the local attempt, check signer possession, revalidate the approved mandate and issue one scoped credential to the local process. Return explicit pending, slow-down, denied, expired and consumed outcomes. |
| `GET /api/v1/agent/connection` | Validate the existing credential and live mandate. Return safe account metadata, granted scopes and expiry. |
| `POST /api/v1/agent/disconnect` | Revoke only the presented credential, including when its mandate has since become inactive. Never grant management rights over other credentials. |

### Pairing rules

1. Add a new identity D1 migration using the next free number. Store digests of device and human codes, signer, allowed deployment, status, times, poll budget and final consent fields. One attempt expires after a proposed ten minutes. Add cleanup in `web/server/retention.mjs`.
2. Return only the trusted verification URL, human code, public signer and expiry to the harness. The private device code remains inside the local process. Keep it out of URLs and tool results. Use HTTPS outside loopback tests, rate-limit code entry and polling, and send private, non-cacheable responses.
3. Have the user compare the displayed signer and pairing code with the local installation. Explain that granting payments lets the device request real testnet transfers within the mandate. Warn against approving unsolicited pairing requests. Browser approval must be a deliberate action.
4. Bind the exchange to proof of possession of the exact local signer using a fresh, single-use, purpose-specific challenge. Bind the challenge to the attempt, origin, chain, vault, mandate, approved scopes and expiry. Keep this separate from payment signing. Never expose a general-purpose signing tool.
5. Atomically consume one approved attempt and insert one credential using the existing credential constraints. Recheck the mandate and signer at exchange. Keep only the token hash server-side. Handle a lost exchange response with a safe restart and cleanup of any undelivered credential. Retries must never mint additional active credentials for one approval.
6. Return promptly from `guardian_login`. Poll inside the local process with bounded backoff and expiry. `guardian_status` reports progress. A second login reuses a pending attempt. On success, persist securely and make tools available in the same session. On cancellation, timeout or process exit, stop polling and expire the attempt.

### First connection is the hardest part

Reuse `web/app/owner/wallet-challenge.jsx`, `vault-picker.jsx`, `enrollment-console.jsx` and `agent-list.jsx`. Preserve the existing chain checkpoint, owner signature, ME ID lookup and on-chain selection checks. Keep the user in a guided setup and return to consent after each prerequisite.

| User state | Browser behavior |
| --- | --- |
| No vault | Offer factory vault setup and resumption. Explain test funds, spending limits and supplier approval. |
| Vault without an agent | Prefill the local **public** signer, require ME ID verification and owner-signed enrollment, then wait for confirmed activation. |
| Matching selected agent | Skip enrollment. Show the vault, signer, requested permissions and duration for approval. |
| Different signer, lost key or new computer | Offer the existing local signer if available, another vault or explicit owner-reviewed replacement. Explain how replacement affects existing devices. Never silently revoke another mandate. |
| Multiple active mandates, incomplete chain data or legacy hosted vault | Explain the conflict and link to the relevant owner action. Refuse pairing until the existing v1 eligibility rules pass. |

Default to status access. Clearly opt in to proposals and payments, including the model data disclosure. Include status with payments so the agent can reconcile results. Preserve the current five-active-credential limit and 1–30 day lifetime capped by the mandate. Require renewed consent on expiry. ME Pass may assist with onboarding later. This flow must work while its developer application is pending.

## Phase 4 — Daily work inside the harness

Keep the six existing tools and add only the missing capabilities. Enforce scopes on the server on every request. Treat all document content as untrusted data.

| User request | Tool or behavior | Required access |
| --- | --- | --- |
| “Connect Guardian” | New `guardian_login` | None |
| “Show my connection and permissions” | New `guardian_status` | Local state, then live validation when connected |
| “Check my limits and this supplier” | New `vault_summary` and `supplier_status` backed by scoped, read-only v1 routes | Status |
| “Read this invoice” | Existing `prepare_proposal` using text supplied by the harness | Proposals |
| “Pay the reviewed invoice” | Existing `request_payment` with a durable operation ID and validated invoice reference | Payments and status |
| “What needs my signature?” | Existing `list_pending_payments` | Payments |
| “Confirm the selected payment” | Existing `confirm_pending_payment` | Payments and status |
| “Did it pay? Show the receipt” | Existing `payment_status` and `verify_receipt` | Status |
| “Disconnect this installation” | New `guardian_logout` | Current installation only |

- [ ] Allow the harness to use its existing file access. Start with plain text. For PDFs or scans, use an approved extraction path or offer the existing browser upload. Never grant the MCP unrestricted filesystem access.
- [ ] Persist the operation ID and reviewed payment fields before submitting. Resolve “pay that invoice” to one unambiguous proposal. Validate the approved supplier, settlement asset, amount, purpose and invoice reference. Route negative, conflicting or uncertain totals to review. Keep manual requests clearly separate. Coordinate with the invoice correctness work before enabling unattended invoice payment.
- [ ] Preserve `checkIntent` in `src/client.mjs` and verify the active mandate ID too. The agent key signs locally. No tool may lift limits, approve its own hold, change a payout, export keys or invoke arbitrary wallet calls. For owner-only actions, return a trusted link and let the user resume from the harness after signing.
- [ ] Default to a short wait and return operation ID plus current status for longer work. On timeout, check the same operation before retrying. Never create a fresh payment on reconnect. Distinguish held, declined, denied, expired, unknown and confirmed outcomes. Show the final settlement receipt for a paid hold.
- [ ] On logout, revoke the installation credential, clear cached access and retain the signer for re-pairing. If offline, disable local use immediately and report remote revocation as pending. Explain that credential revocation leaves the on-chain mandate intact. Provide a separate owner link for mandate revocation.

## Phase 5 — Prove it works before publishing

- [ ] Extend `tests/agent-mcp.test.mjs` for signed-out startup, the expanded tool list, CLI compatibility, sign-in without restart and secret-free output. Preserve coverage for incomplete legacy configuration.
- [ ] Add D1 tests for simultaneous exchanges, wrong browser or signer, expired code, canceled login, wrong vault, reduced scopes, credential cap, revoked mandate, credential expiry, lost response and logout.
- [ ] Add an integration test alongside `tests/integration/agent-api-v1.test.mjs` using local D1 and Anvil. Pair, submit a valid payment, verify the receipt, deny a changed recipient, handle a hold, restart, retry and revoke. Assert the balance moves exactly once for the valid operation.
- [ ] Test the packed npm artifact with an empty user profile. Run a real browser consent flow against staging and verify at least two coding harnesses before claiming compatibility. Record client and OS versions, startup, link rendering, return without restart, restart persistence, cancellation and logout. Label all untested combinations.
- [ ] Update package usage, `docs/openapi.yaml`, `docs/agent-api.md` and the owner page with tested installation instructions, access boundaries, data handling, recovery and removal. Add a visible “Connected coding agents” list using existing credential controls.

Run from the repository root. Finish the production build before integration tests.

```powershell
git branch --show-current
node --test tests/agent-mcp.test.mjs tests/agent-credentials.test.mjs
npm run check
forge build --root contracts
npm run build
npm run test:integration
npm pack --dry-run --workspace guardian-agent-mcp
git diff --check
git status --short --branch
```

**Rollout order:** additive migration → disabled server routes → staging consent and test package → verified harnesses → enable pairing → publish a versioned package → update install snippets. Keep legacy credentials working. For rollback, disable new pairing and exchanges, expire pending attempts, retain disconnect and revocation, and reconcile outstanding transactions. Never invalidate unrelated installations.

**Demo acceptance:** Starting with an empty MCP config and an eligible owner, install Guardian, connect from chat, approve in the browser, inspect a supplier, propose an invoice, pay it, verify the receipt, restart the harness and disconnect. Show that the next payment attempt fails until the owner reconnects. No dashboard visit should be needed for ordinary delegated work after setup.
