# ME Pass integration plan for Guardian

**Branch rule — create and implement this work on `feat/me-pass`. Never implement, commit or push it directly on `main`.** Open a pull request into `main` after the checks below pass.

The planning branch was created locally from `main` at `7214744`. The developer application is under review. This document describes proposed work. No ME Pass functionality has shipped.

## 1. Start here

Check the working tree before changing branches.

```powershell
git status --short --branch
git branch --list feat/me-pass
git branch --remotes --list origin/feat/me-pass
```

- If already on `feat/me-pass`, stay there. If the branch exists locally, run `git switch feat/me-pass`.
- If only the remote branch exists, run `git switch --track origin/feat/me-pass`.
- On a fresh checkout where neither branch exists, run `git fetch origin`, check for the remote branch again, then run `git switch -c feat/me-pass origin/main` if still absent. Preserve any unrelated local work.
- Run `git branch --show-current` before editing and committing. It must print `feat/me-pass`. Keep application credentials and device test data out of Git.

**First deliverable while approval is pending:** a working owner onboarding flow using a simulated ME Pass host in local tests. Keep production behavior unchanged. Start with phases A and B, then implement the local parts of C and D.

## 2. Define the release

An owner opens Guardian inside ME Pass, authorizes sharing their account, sees which address Guardian received and proves control of the vault wallet. Guardian checks the wallet's ME ID association through the existing identity service. The owner can then use the existing console. If wallet signing is unavailable, offer the public preview and a link to open Guardian in a compatible browser wallet.

| Capability | Evidence required before enabling it |
| --- | --- |
| In-app onboarding | Real host returns supported responses on each targeted mobile platform. Browser wallet discovery still works outside the app. |
| ME Pass account authorization | The server completes a real authorization exchange for Guardian's registered application and matches it to the initiating browser. |
| Vault owner access | The existing signed challenge succeeds for the owner address on the expected network. Existing vault ownership and session checks pass. |
| Native approval of held payments | A real device can sign Guardian's exact EVM requests on ME Hub testnet chain 400 and the resulting receipts verify. This is an optional second release. |

**Preserve the existing authority model.** A bridge response, callback, ME ID, screenshot or address alone must never create a `guardian_session` or authorize access to private vault data. Do not import a seed phrase or private key. Keep the browser wallet option available. No Solidity, factory, signer, relayer or agent credential changes are needed for onboarding.

## 3. Phase A — Establish the baseline and configuration

- [ ] Read `web/AGENTS.md` before implementation. Run the existing wallet, address and owner session tests listed below. Capture the current browser behavior with no wallet and with multiple providers.
- [ ] Trace `web/app/owner/wallet-challenge.jsx`, `wallet-providers.mjs`, `me-address.jsx`, `web/server/identity/cloudflare-http.mjs`, `me-lookup.mjs` and `web/server/vaults/access.mjs`. Reuse the challenge, origin, chain checkpoint, session, owner and ME ID checks.
- [ ] Add proposed runtime settings through `web/server/runtime-env.mjs` and the existing local and Cloudflare configuration paths. Document empty examples in `.env.example`. Verify `scripts/cloudflare-stage.mjs` and release configuration preserve only intended public settings.

| Proposed setting | Default and handling |
| --- | --- |
| `GUARDIAN_ME_PASS_ENABLED` | `false`. Controls onboarding and new authorization attempts. |
| `GUARDIAN_ME_PASS_EVM_ENABLED` | `false`. Has no effect unless onboarding is enabled and device support is proven. |
| `GUARDIAN_ME_PASS_APP_CODE` | Registered application identifier for this environment. Keep server-side unless the launch protocol requires it. |
| `GUARDIAN_ME_PASS_SECRET_KEY` | Server-only secret in the appropriate Worker. Never expose through public variables, builds, browser storage, traces or logs. |
| `GUARDIAN_ME_PASS_ENVIRONMENT` | Select an allowlisted platform environment. Confirm the official endpoints for the account before use. Keep staging and production separate. |

- [ ] Derive the callback from the configured HTTPS origin and fixed route. Send only a boolean availability flag to the UI. If configuration is incomplete, disable the option and keep the ordinary wallet flow working.
- [ ] Use an injected fake provider in tests. Keep the fake provider outside deployed routes. A query parameter or browser flag must never enable simulated authorization.

**Exit check:** With flags off, no bridge listener, outbound ME Pass request, new owner permission or visible dead button appears.

## 4. Phase B — Add the mobile entry point

- [ ] Add `web/app/owner/me-pass-bridge.mjs` for host detection, `getUserInfo`, request correlation, timeouts and cleanup. Follow the [JSBridge guide](https://mepassportal-open.mec.me/en-US/docs/article_2) and [host guide](https://mepassportal-open.mec.me/en-US/docs/article_3). Preserve any existing `window.MeConnect` handler and restore it on teardown. Ignore unrelated, stale and repeated messages.
- [ ] Add `web/app/owner/me-pass-connect.jsx` beside the existing wallet picker. Distinguish waiting, canceled, timed out, account connected, wallet signature required and unavailable. Announce state changes accessibly and prevent repeated taps from starting overlapping attempts.
- [ ] Treat host account data as a display hint. Compare a validated EVM address with its `me1` encoding using `web/shared/me-address.mjs`. If the returned account is a distinct subaccount, use the existing server association checks. Never infer wallet ownership from a matching ME ID. If mapping is uncertain, stop linking and explain which wallet is needed.
- [ ] Provide `/owner/preview` and `/verify` as wallet-free fallbacks. Outside the host, leave the existing browser connection path intact. Do not invent a deep link or reuse the developer portal login QR code for end users.

**Exit check:** Run a local browser test for both host families and a normal browser. Exercise missing host, rejection, timeout, account switch, app resume and remount. None of these tests should grant owner access through simulated host data.

## 5. Phase C — Implement server authorization behind the flag

Build against fixtures while approval is pending. Confirm the actual app launch mechanism, callback fields and provider responses before making live requests. Use the [Authorization API](https://mepassportal-open.mec.me/en-US/docs/article_5) as the protocol reference.

| Proposed route | Responsibility |
| --- | --- |
| `POST /api/me-pass/start` | Check origin, apply a request budget, create a short-lived browser-bound attempt and request a single-use platform authorization code. Return only the launch data required by the approved client. |
| `GET /api/me-pass/callback` | Accept the platform's server callback. Match the issued code, handle cancel and expiry, validate the platform response server-side and record the outcome once. This endpoint has no browser session dependency. |
| `POST /api/me-pass/status` | Require the initiating browser's attempt cookie and same-origin request. Return only the current state and minimal confirmed address. Stop polling at a terminal state or expiry. |
| `POST /api/me-pass/disconnect` | Invalidate the attempt, clear its cookie and reset the linked UI. Preserve the separate owner session rules. |

- [ ] Keep provider calls in a server-only module under `web/server/identity/`. Use the provider's documented request signing and response handling with established libraries. Validate app code, freshness, requested scope and wallet address. Verify provider support for binding the returned token to the original authorization attempt. Keep the feature disabled if that binding cannot be established.
- [ ] Add the next numbered identity D1 migration under `web/migrations/`. At the planning baseline the next number is `0031`. Use a separate attempts table with a random attempt ID, browser token digest, unique authorization code digest, state, minimal confirmed address and expiry timestamps. Add expiry cleanup to `web/server/retention.mjs`.
- [ ] Store the browser token in a short-lived Secure, HttpOnly cookie on HTTPS. Enforce one-time atomic state transitions in D1. Support duplicate callback delivery without creating extra sessions. A canceled, consumed or expired attempt cannot become authorized later.
- [ ] The documented callback carries a token in its query string. Redact query values in edge, app and error logs before live testing. Never redirect that URL to a user page. Return private, non-cacheable responses. Avoid persisting raw tokens, profile data, phone, email, names or raw ME IDs.
- [ ] Test the provider's cancellation and retry behavior in staging. The published callback table and example differ on success values. Reject ambiguous results until confirmed. Acknowledge completed callbacks promptly and make transient errors retryable.

**Exit check:** Two simultaneous browsers cannot read each other's attempts. A callback by itself creates zero rows in `owner_sessions`. A successful account authorization still displays “Wallet signature required.”

## 6. Phase D — Connect the verified wallet

- [ ] In `wallet-challenge.jsx`, use the selected wallet provider and existing challenge flow. Check the expected address, chain ID and checkpoint, then ask for the existing `personal_sign` message. Let `/api/owner/sessions` verify the signature. Compare the returned account to the authorized account before showing a linked state.
- [ ] Keep `/api/owner/association` and the enrollment-time issuer lookup authoritative for ME ID. Show separate statuses for ME Pass authorization, wallet ownership and ME ID association. Handle missing, incomplete, mismatched and unavailable associations.
- [ ] On account or network change, discard the current attempt and clear selected vault and private UI state. Ignore delayed callbacks from the old attempt. Require a fresh signature when the owner session expires.
- [ ] If the host cannot sign, show the verified account hint and offer a fresh browser wallet connection. Do not transfer credentials, tokens or owner cookies in links. If the browser is a new session, require fresh authorization there for any linked status.

**Exit check:** A matching owner sees only their own vaults. An unrelated signer cannot use the ME Pass identity to obtain another wallet's access. The original standalone browser flow still works without ME Pass.

## 7. Phase E — After developer approval

Developer approval, app registration and release approval are separate milestones. Follow the [Open Platform operating guide](https://mepassportal-open.mec.me/en-US/docs/article_1).

- [ ] Register Guardian in the [ME Pass portal](https://mepassportal-open.mec.me/en-US). Select service loading if available for the hosted app. Use the staging HTTPS owner URL and register the staging callback separately. Configure test members and obtain the app code and secret through the portal.
- [ ] Confirm the approved user authorization entry point, supported scopes, token binding, test network and callback format. Never assume a portal login is a Guardian login. Verify whether the host uses a top-level WebView. Keep Guardian's anti-framing protections in place.
- [ ] Enable only onboarding on staging. Test on real Android and iOS devices where available. Record platform, app version, observed address format, success, cancellation, expired attempts, retries, app resume and account changes. Mark any untested platform explicitly.
- [ ] Check that no sensitive callback information appears in logs or analytics. Verify ordinary browser login and the public verifier again with the feature enabled.

### Optional phase F — Native vault approval

The bridge documents `sendAuthSign` for several message types. Its presence does not establish arbitrary EVM support. Before building a signing adapter, obtain explicit support and test the following on an isolated, funded testnet vault.

1. Resolve the intended EVM account, verify chain 400 and read the pinned checkpoint.
2. Sign Guardian's exact ownership challenge and verify it with the existing session handler.
3. Submit an owner-reviewed EVM transaction with the exact destination, calldata and value. Check the transaction hash and receipt against the expected vault and chain.
4. Reuse `web/app/owner/vault-controls.jsx`. Show the amount, asset, supplier, payout, vault, request hash and remaining time. Exercise decline, expiry and approval followed by separate finalization. Approval alone must never show “Paid.” Recheck chain state and verify the final receipt.
5. Test a rejected signature, an account switch, a stale request and an interrupted submission. Reconcile the existing transaction before offering another submission.

If any required capability is unavailable, keep the EVM flag off. Ship only the verified onboarding capabilities and browser fallback. Do not substitute a plain token transfer for a vault call.

## 8. Verification and release

Add tests alongside `tests/wallet-providers.test.mjs`, `tests/me-address.test.mjs`, `tests/cloudflare-identity-http.test.mjs` and `tests/integration/held-payments.test.mjs`. Use the local D1 and Anvil helpers. Cover disabled configuration, host failure, malformed callbacks, duplicate delivery, crossed browser attempts, expired sessions, wrong app, wrong account, wrong network, unrelated tenant and rollback.

Run from the repository root. Finish both builds before starting integration tests.

```powershell
git branch --show-current
node --test tests/wallet-providers.test.mjs tests/me-address.test.mjs tests/cloudflare-identity-http.test.mjs
npm run check
forge build --root contracts
npm run build
npm run test:integration
forge fmt --root contracts --check
forge lint --root contracts --deny warnings
forge test --root contracts
git diff --check
git status --short --branch
```

Record baseline failures separately. The earlier review found a Forge formatting discrepancy in `GuardianVault.sol`. Avoid unrelated contract changes because deployed factories pin creation bytecode.

### Pull request checklist

- [ ] Source branch is `feat/me-pass`, target is `main`. Review the full diff and check new files for secrets before publishing.
- [ ] Include test results, sanitized screenshots, supported device versions and any deferred signing features. Identify mock results separately from real device evidence.
- [ ] Keep production flags disabled until staging passes and the intended release is approved. Apply the additive migration before enabling routes. Review platform listing and production rollout separately.
- [ ] Test rollback by disabling EVM first and onboarding second. Reject new attempts, expire pending attempts, ignore late callbacks and keep browser wallet access operational. Reconcile already submitted transactions. Do not drop data or redeploy contracts during rollback.

## 9. Parallel work while waiting

Track the invoice fixes in a separate branch and pull request from `main`, such as `fix/invoice-validation`. Keep them independent of ME Pass so either change can ship first.

1. Reject negative, ambiguous and conflicting totals. Carry the vault's settlement asset and precision through proposal and payment.
2. Bind invoice references to the reviewed invoice, reject empty normalized IDs and flag duplicate documents under changed references.
3. Clear stale invoice references on replacement, apply delayed proposals safely and let owners move on from expired holds.
4. Demonstrate a valid invoice, redirected payout, credit note and duplicate with synthetic data. Identify which outcomes came from pre-payment validation and which were recorded on chain.

ME Pass can improve onboarding. It cannot establish that an invoice is owed or that a supplier is a particular business.
