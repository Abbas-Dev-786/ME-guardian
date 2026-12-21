# ME Pass for Guardian's local MCP and owner console

**Implement on `feat/me-pass-mcp` and open a pull request into `main`. Never implement, commit or push this work directly on `main`.**

This branch starts from `11098b9`, which includes the MCP login merge. The older `feat/me-pass` branch predates that merge and contains a differently cased plan. Keep one file at `plan/ME-pass.md`. Check `git status --short --branch` and `git branch --show-current` before editing or committing. On a new checkout, fetch and track the feature branch if published. Otherwise create it from current `origin/main` with `git switch -c feat/me-pass-mcp origin/main`. Preserve unrelated local changes.

## 1. Release decision

**Keep Guardian's existing install and browser pairing experience.** Add an optional **Check account with ME Pass** action to the browser wallet step shared by `/connect/mcp` and `/owner`. It helps the owner choose the right wallet and catch a mismatch before approving a device. Limit the link to the current browser attempt. Owners can skip it, use their usual EVM wallet and return to their coding harness.

**ME Guardian is registered for Authorized Login.** The public application lookup succeeded. Keep `GUARDIAN_ME_PASS_ENABLED=false` until the signed request, desktop handoff and callback have been verified together. Wallet-only login remains available.

### Provider verification on 21 December 2026

| Check | Result |
| --- | --- |
| [Live application lookup](https://mepassportal-open.mec.me/api/portal/customer/openWeb/app/auth/getAppAuthorizeInfo?appCode=AU202612211488&language=en_US) | HTTP 200 and business code `"200"` returned `ME Guardian`, `appCode=AU202612211488` and `type=AUTHORIZATION`. This read-only check required no secret. |
| API gateway | `https://mepassportal-open.mec.me/api/portal` worked for the lookup. Guardian's adapter appends `/customer/openWeb/app/auth` once. Signed code creation and token exchange remain untested on this gateway. |
| Testing access | The lookup confirms registration. A successful signed `createMiniappAuthCode` response is still needed to verify code issuance for this application and environment. |
| Test environment | The [operating guide](https://mepassportal-open.mec.me/en-US/docs/article_1) links to the [UAT portal](https://me-open-portal.meuat.xyz/zh-TW). It timed out during the check. The testnet authorization API host remains unconfirmed. ME Hub chain 400 identifies the blockchain only. |
| Desktop handoff | The [Authorization API](https://mepassportal-open.mec.me/en-US/docs/article_5) describes an authorization code and refers to QR use. The partner QR payload or launch URL remains undocumented. The developer login QR is specific to the portal. |
| Guardian callback | The local GET handler exists. An empty GET to the deployed URL below returned HTTP 404 with HTML. Deployment, console registration and callback delivery remain unverified. |

**Callback Address for the current Guardian origin** (70 characters)

```text
https://guardian-verifier.abbasbhp787.workers.dev/api/me-pass/callback
```

Register the exact HTTPS URL for the environment being tested. Use the staging origin for a separate staging deployment. The provider calls this URL directly. Keep the MCP pairing URL and its human code out of the callback configuration.

| Responsibility | Authority |
| --- | --- |
| Identify the selected ME Pass account | Server-validated authorization, used only as an account hint |
| Prove vault ownership | Owner wallet, ME Hub testnet chain 400 and pinned checkpoint, signed challenge, Guardian session and vault ownership checks |
| Establish ME ID association | Existing issuer lookup, including the enrollment-time check |
| Grant access to a coding agent | Explicit owner decision for the displayed device, signer, vault, scopes and duration, followed by local proof of signer possession |
| Request and settle payments | Local agent signer, scoped credential, existing relayer and Solidity vault policy. Owner actions on holds still require the owner wallet. |

ME Pass support confirmed testnet access. The [Mini Program JSBridge guide, section 5.14](https://mepassportal-open.mec.me/en-US/docs/article_2) lists `MsgSend`, `MsgNewRecord` and `MsgExecuteContract` for `sendAuthSign`. Support identified `MsgExecuteContract` as a CosmWasm message with a JSON payload and optional funds. Guardian's Solidity vault needs EVM calldata. The documented bridge does not establish support for Guardian's `personal_sign` or `eth_sendTransaction` requests. Keep the browser wallet and local signer. Never substitute a transfer for a vault call.

## 2. What already works

Baseline reviewed against the code at `11098b9` and package `guardian-agent-mcp` 3.1.0. Reuse these pieces.

1. **Install.** The local stdio package supports Codex, Cursor, Kiro and Claude Code. For example, run `npx -y guardian-agent-mcp@3.1.0 install --harness codex --scope personal` on a test profile. The package keeps a signer per Guardian origin in the local secret store. Surface the existing warning when storage is memory-only. Preserve legacy environment configuration.
2. **Start.** The harness calls `guardian_login`. The default scope is `status`. Request `proposals` to prepare proposals and `payments` to request payments, only when needed. `POST /api/mcp/pair/start` returns a human code, a verification URL and a private device code. Only the human code and verification URL belong in the user-facing flow alongside the public signer. The client polls `POST /api/mcp/pair/exchange` using the server interval.
3. **Verify.** `web/app/connect/mcp/page.jsx` passes `/connect/mcp?code=XXXX-XXXX` to `connect-flow.jsx`. `WalletChallenge` verifies the wallet, then renders `ConsentFlow` through `afterVault`. The signed-in owner looks up the request at `GET /api/owner/mcp/attempt`. Preserve the existing vault picker, ME ID check and enrollment with `initialSigner={attempt.signer}` for new devices.
4. **Decide.** Compare the human code and agent signer with the harness. Select an eligible factory vault with the exact signer as its sole active mandate. The owner can deny or explicitly approve a subset of requested scopes. Keep `status` required, additional scopes unchecked and duration capped by the mandate and 30 days. Submit through `POST /api/owner/mcp/decision`.
5. **Return to the harness.** The MCP signs the exchange challenge locally and receives the scoped `gak_` credential. Check `guardian_status` and its live status. Use `vault_summary`, `supplier_status`, `prepare_proposal`, `request_payment`, `list_pending_payments`, `confirm_pending_payment`, `payment_status` and `verify_receipt` as authorized. Never retry a payment automatically after login.
6. **Disconnect.** `guardian_logout` clears local access and attempts remote revocation while keeping the signer. The owner can revoke credentials in Connected Agents on `/owner`. On-chain mandate revocation remains a separate action.

### Working tree checks on 21 December 2026

| Test files | Observed result |
| --- | --- |
| `tests/me-pass.test.mjs` and `tests/me-pass-ui.test.mjs` | 40 passed with simulated provider responses. Real phone authorization remains untested. |
| `tests/agent-mcp.test.mjs` | 20 passed, 15 failed across upgrades, login recovery and credential reconciliation. The initial run stalled after failures. The isolated rerun used `--test-force-exit` to collect counts. Verify normal exit after fixes. |
| `tests/integration/mcp-login.test.mjs` | The upgrade and subsequent mandate revocation scenarios failed. They share setup, so rerun both after fixing the upgrade before diagnosing revocation independently. |

**Release remains blocked** until the MCP regressions pass and the live authorization checks in section 5 succeed.

### Earlier baseline at `11098b9`

- 180 focused tests and 12 integration tests passed. The local D1 and Anvil scenarios exercised pairing, reads, proposal payment, retry protection, receipt verification, changed payout refusal, holds, restart, logout and mandate revocation. The integration harness supplies an owner session, in-memory secret storage and simulated model responses.
- The npm registry returned 3.1.0. The deployed `/connect/mcp` returned 200, an empty start request returned 400 `invalid_request` and the connection endpoint without a credential returned 401. These checks stop before wallet approval. A live harness pairing and real ME Pass device test remain outstanding.

## 3. Verify the MCP permission upgrade before release

**Reproduced on the 3.1.0 baseline independently of ME Pass.** The original happy path requested all three scopes at once. The two-step regression now exists in `tests/integration/mcp-login.test.mjs` and exercises the following sequence.

1. Pair a clean profile with `status` only. Approve it and verify live status is active.
2. Call `guardian_login` with `["status", "payments"]` on that profile. Approve both for the same signer.
3. The exchange completes on the server, but the client reports `cancelled`. The profile still says `connected` with `status` and its credential is missing. After restarting, `guardian_status` reports `signed_out` while default `guardian_login` reports “Already connected.”

**Cause.** In `packages/guardian-agent-mcp/src/connection.mjs`, `login()` retains the unexpired connected profile without recording the new pending attempt. `complete()` writes the credential before checking for a matching pending attempt, then deletes it when that check fails. The early return in `login()` also overrides a signed-out result from `resolve()`.

- [x] Add the two-step regression to the integration suite and focused cases in `tests/agent-mcp.test.mjs` for approval, reduced scope, denial, cancellation, expiry, storage failure, competing processes and logout during exchange.
- [ ] Track pending upgrades separately from active access. Check attempt ownership under the profile lock, stage new credentials by ID and switch the active reference only on success. Clean up only the losing attempt's secrets. Invalidate cached clients. Preserve valid prior access on denial and reconcile credentials that were issued but never saved.
- [ ] Report “Already connected” only for a usable connection. Test a missing credential after restart, signer mismatch and revoked access. Distinguish unreachable service from revocation. Require a fresh decision for new permissions.
- [ ] Verify a successful upgrade survives restart with the same signer and exactly the granted scopes. Confirm no payment is submitted during recovery. Publish and retest the corrected package before advertising in-session upgrades.

**Temporary recovery tested locally.** Run `guardian_logout`, then start a fresh `guardian_login` with the required scopes and approve again. Verify the signer and live status. Check Connected Agents and revoke stale entries. When the secret was already lost, logout reported `not_needed` for remote revocation, so local logout alone cannot prove old credentials were revoked.

## 4. Complete the optional account check

### Phase A — Configuration and fixtures

- [ ] Read `web/AGENTS.md` before implementation. Record current behavior with no wallet, multiple providers, a new owner and a returning owner. Keep the MCP fix independently reviewable.
- [ ] Route settings through `web/server/runtime-env.mjs`, local configuration and the appropriate Cloudflare Worker. Document empty examples in `.env.example` and check `scripts/cloudflare-stage.mjs`. Expose only an availability boolean in the page. Derive the fixed callback URL from the configured HTTPS origin.
- [x] Restrict the simulated provider to injected test fixtures. With incomplete configuration, retain the wallet flow and make no outbound ME Pass request.

| Setting | Handling |
| --- | --- |
| `GUARDIAN_MCP_PAIRING` | Existing independent switch. Set to `enabled` for pairing tests. ME Pass must never override it. |
| `GUARDIAN_ME_PASS_ENABLED` | Default to `false`. Enable on staging at step 3 of section 5. Leave production off until all checks pass. |
| `GUARDIAN_ME_PASS_ENVIRONMENT` | Leave unset. The provider allowlist is empty. Add a named environment only after confirming the appropriate gateway and handoff. Keep staging separate from production. |
| `GUARDIAN_ME_PASS_APP_CODE` | `AU202612211488` for the verified ME Guardian registration. Confirm the registration separately if using another environment. |
| `GUARDIAN_ME_PASS_SECRET_KEY` | Store as a server-only Worker secret. Keep its value out of Git, browser code, URLs, logs and traces. |

### Phase B — Browser-bound server authorization

The local adapter is in [provider.mjs](../web/server/me-pass/provider.mjs). [attempts.mjs](../web/server/me-pass/attempts.mjs) manages browser attempts. Its `launchFor` function currently supports tests only. The start handler checks for a launch method before requesting an authorization code. Adding an environment entry alone will leave login unavailable.

| Local endpoint | Required behavior |
| --- | --- |
| `POST /api/me-pass/start` | Check origin and rate limits. Create a short-lived browser attempt, call `createMiniappAuthCode` server-side and return only approved launch data. |
| `GET /api/me-pass/callback` | Receive the provider's server callback without depending on a browser cookie. Validate the issued code, expiry and result. Fetch `userAuthInfo` with the returned `accessToken` as its `code` argument. Validate the response, app code, scope and address before recording success once. |
| `POST /api/me-pass/status` | Check same-origin request and attempt cookie. Return minimal state and the confirmed address only to the initiating browser. Stop polling on completion, cancellation or expiry. |
| `POST /api/me-pass/disconnect` | Invalidate the attempt and clear its cookie and account hint. Leave owner sessions, MCP credentials and on-chain mandates independent. |

- [x] Add [0032_me_pass_attempts.sql](../web/migrations/0032_me_pass_attempts.sql) and cleanup in `web/server/retention.mjs`. Keep browser and provider code digests in a separate table. Deployment of this migration remains a staging task.
- [ ] Keep **three codes separate**. The MCP human `code` stays on `/connect/mcp`. The provider's callback `code` belongs solely to the ME Pass attempt. The private MCP device code stays with the local client and pairing API. Never pass MCP details to ME Pass or forward the provider callback URL to a browser. Preserve the original Guardian tab and poll there. Allow only `/owner` or `/connect/mcp` as resume destinations.
- [ ] Use the documented server request signing and response handling. Redact query strings from inbound callbacks and outbound user information requests at the edge, Worker and error reporter. Use private, non-cacheable responses. Never persist raw tokens, raw ME IDs, names, phone numbers or email. Never send provider data to the model, CLI or MCP profile.
- [ ] Confirm callback success, `used`, `result` and `cancelResult` semantics with the provider. The example mixes success and cancellation. Reject ambiguous combinations. Handle duplicate deliveries idempotently, allow bounded retries on transient failures and reject late callbacks for closed attempts.

**Exit check** — Two browsers cannot read each other's results. An ME Pass callback alone creates no `owner_sessions` row, pairing decision, agent credential or transaction.

### Phase C — Integrate with the existing owner and consent screens

- [x] Add `web/app/owner/me-pass-connect.jsx` to the shared `wallet-challenge.jsx` used by both entry pages.
- [ ] Verify `ConnectMcp`, the `afterVault` callback, address/vault resets and the no-referrer policy in a browser. Offer “Continue with wallet” throughout. Announce waiting, cancellation, timeout, account found, mismatch and signature required. Prevent duplicate starts.
- [ ] Show the confirmed account as a hint. Compare validated EVM and `me1` representations using `web/shared/me-address.mjs`. Distinct subaccounts require authoritative mapping. If the link cannot be verified, clear it and let the owner select the correct wallet or explicitly continue without ME Pass. Never infer ownership from a shared ME ID.
- [ ] Preserve `/api/owner/challenges`, `wallet-providers.mjs` network verification, `personal_sign`, `/api/owner/sessions` and `web/server/vaults/access.mjs`. Only a verified signature creates `guardian_session`. Keep `/api/owner/association` and enrollment checks authoritative. Display account authorization, wallet ownership and ME ID status separately.
- [ ] On resume, look up the original human code again through the authenticated owner route. Clear stale consent, scopes and confirmation on owner, vault, code or signer change. Require an explicit decision on the current request. A callback, tab focus or link click cannot approve a connection.
- [ ] Respect independent expiries. The pairing lasts 10 minutes and the signer challenge lasts at most two minutes. ME Pass cannot extend either. If the pairing expires, ask the user to call `guardian_login` again and compare the new code and signer. If the owner session expires, reverify the wallet. If only ME Pass expires, drop the hint. Never carry approval or replay a payment.
- [ ] Without a compatible wallet, offer `/owner/preview` and `/verify`. Require fresh authorization in a different browser for linked status. Never transfer cookies, tokens or keys in links.

**Local acceptance check** — Demonstrate both pages with simulated success, rejection and timeout, followed by real Guardian wallet and consent checks. A user who skips ME Pass must complete the same pairing as before.

## 5. Staging, verification and rollout

### Verify real authorization in order

1. **Prepare staging.** Confirm the authorized environment for this app, apply migration `0032_me_pass_attempts.sql`, deploy the callback route and verify query redaction. Check the response body with the feature off. A Guardian JSON `me_pass_unavailable` response distinguishes the disabled handler from an HTML 404. Register the matching callback from section 1.
2. **Test issuance server-side.** Use the provider adapter in an isolated staging check with the confirmed gateway and Worker secret. Send a signed `POST /customer/openWeb/app/auth/createMiniappAuthCode`. Require business code `"200"`, a single-use `authCode` and positive `authCodeExpireSeconds`. Record the result and lifetime only. `CUSTOMER30001` indicates an unknown application, `CUSTOMER30002` a signature failure and `CUSTOMER30003` unavailable authorization. Do not expose an unsigned or test-only launch route.
3. **Confirm the phone handoff.** Obtain the partner QR payload or launch URL from an official example or [ME Pass technical support](https://mepassportal-open.mec.me/en-US/tech-support/contact-us). Implement it in `launchFor` and add the confirmed environment to the allowlist. Ensure the UI stays hidden if either is missing. Then enable only staging and start a fresh attempt.
4. **Complete one real login.** Verify the callback code matches that attempt. Use the callback's `accessToken` as the `code` argument of `GET /customer/openWeb/app/auth/userAuthInfo`. Verify app code, minimum scope, address format and binding to the issued code. Test cancellation, duplicate delivery and expiry. Record sanitized outcomes. Keep production disabled if the binding or success signal is ambiguous.
5. **Verify the return to MCP.** Confirm that only the initiating browser receives the hint. Complete the wallet signature, explicit owner consent and local signer challenge. Check live status from the same harness. Repeat with ME Pass skipped.

### Regression checks

Run the following matrix with the optional feature off and on where applicable.

| Scenario | Must demonstrate |
| --- | --- |
| Fresh install and returning owner | Skip or complete ME Pass, verify wallet, enroll or select the exact signer, approve least privilege and check live access from the same harness. Restart retains authorized access with persistent storage. |
| Consent denied or interrupted | No grant after denial, expiry, stale tab, changed code, wrong signer, wrong chain, changed vault, inactive mandate or missing association during enrollment. No automatic payment retry. |
| Unauthorized or malformed callback | Wrong app, mismatched code/token, duplicate delivery, crossed browsers, cancellation, timeouts and delayed responses cannot grant access or leak private data. |
| Scope upgrade and payment | Run section 3, then prepare a proposal, request payment, verify receipt, exercise a hold and confirm retries cannot pay twice. |
| Independent revocation | Disconnect ME Pass, log out of MCP, revoke through Connected Agents and revoke the mandate in separate runs. Check each has only the intended effect. |
| Rollback | Disable ME Pass, expire pending attempts and ignore late callbacks. Preserve wallet pairing, valid agent connections and receipt verification. A disabled MCP pairing flag must still block new pairings. |

Run from the repository root. The focused tests below cover the review baseline. Build the contracts and web app before running integration tests.

```powershell
node --test tests/me-pass.test.mjs tests/me-pass-ui.test.mjs
node --test tests/agent-mcp*.test.mjs tests/mcp-*.test.mjs tests/agent-credentials.test.mjs tests/agent-read-routes.test.mjs tests/connected-agents.test.mjs tests/retention.test.mjs tests/wallet-providers.test.mjs tests/me-address.test.mjs tests/cloudflare-identity-http.test.mjs
npm run check
forge build --root contracts
npm run build
node --test tests/integration/mcp-login.test.mjs tests/integration/agent-api-v1.test.mjs
npm run test:integration
forge fmt --root contracts --check
forge lint --root contracts --deny warnings
forge test --root contracts
git diff --check
git status --short --branch
```

The existing Forge formatting check fails in `contracts/src/GuardianVault.sol` near line 320. Track that separately. Avoid unrelated contract edits because deployed factories pin creation bytecode.

- [ ] Test a clean install in a real coding harness. Record OS, harness, package version, mobile app version, sanitized screenshots and results. Separate simulated runs from real Android and iOS evidence. Identify untested platforms.
- [ ] Verify query redaction and rollback. Review new files for secrets. Open the PR from `feat/me-pass-mcp` into `main`. Keep production disabled until staging passes and the intended release is approved. No contract redeployment is needed.

## 6. Optional later release — Mini Program

Treat this as separate from Authorized Login. The portal allows up to ten experience member addresses for pre-release Mini Program testing. Start with read-only verification or preview. Follow the [host guide](https://mepassportal-open.mec.me/en-US/docs/article_3) and JSBridge guide. Isolate host detection and `getUserInfo` in a mobile adapter. Correlate responses, restore existing handlers on teardown and test rejection, timeout, remount, account switch and resume. Preserve anti-framing protections.

Defer native vault actions until the provider documents a compatible EVM interface and real devices prove all of the following on an isolated testnet vault.

1. Resolve the expected EVM account, verify chain 400 and checkpoint, and complete Guardian's exact signed challenge.
2. Submit an owner-reviewed transaction with the exact vault address, calldata and value. Verify chain, transaction hash and receipt.
3. Reuse `web/app/owner/vault-controls.jsx` to display amount, asset, supplier, payout, vault, request hash and remaining time. Test decline, expiry, approval and separate finalization. Display “Paid” only after verified settlement. Reconcile interrupted submissions before retrying.

## 7. Separate invoice work

Track the invoice fixes in a separate branch and pull request from `main`, such as `fix/invoice-validation`. Keep them independent of ME Pass so either change can ship first.

1. Reject negative, ambiguous and conflicting totals. Carry the vault's settlement asset and precision through proposal and payment.
2. Bind invoice references to the reviewed invoice, reject empty normalized IDs and flag duplicate documents under changed references.
3. Clear stale invoice references on replacement, apply delayed proposals safely and let owners move on from expired holds.
4. Demonstrate a valid invoice, redirected payout, credit note and duplicate with synthetic data. Identify which outcomes came from pre-payment validation and which were recorded on chain.

ME Pass can improve onboarding. It cannot establish that an invoice is owed or that a supplier is a particular business.
