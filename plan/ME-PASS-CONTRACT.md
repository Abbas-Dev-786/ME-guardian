# ME Pass implementation handoff

Work on `feat/me-pass-mcp`. Never implement on `main`. Read the [release plan](ME-pass.md) and [web instructions](../web/AGENTS.md) before editing. Check `git status --short --branch` and preserve existing work. Do not commit, push, deploy, send messages or change console settings during this local task. No new npm dependencies are needed.

**Resume at [section 4](#4-conditions-for-staging).** Sections 1–3 are complete in the working tree above `0d22918`. Preserve the uncommitted edits and the two new files in section 1. Keep the working MCP signer, consent flow, contracts and invoice logic unchanged.

**Evidence boundary.** The implementing agent reported one successful signed issuance with an effective lifetime of **120 seconds**. The code was discarded. Phone approval, delivery to Guardian and a real `userAuthInfo` exchange remain unverified. No deployment or shared D1 migration was reported. Production stays disabled.

## 1. Build the issuance check

**Complete.** The [CLI](../scripts/test-me-pass-auth.mjs) and [25 offline tests](../tests/me-pass-auth.test.mjs) exercise issuance independently of the browser, deployed callback, D1 and mobile launch. Keep these files together when preparing the change for review.

### Configuration

Use the private, ignored `.env` at the repository root or equivalent process settings. Preserve existing settings. The project owner supplies the secret locally. Never display the file or ask for the secret in chat.

```dotenv
GUARDIAN_ME_PASS_ENABLED=false
GUARDIAN_ME_PASS_APP_CODE=AU202612211488
GUARDIAN_ME_PASS_SECRET_KEY=
```

Leave `GUARDIAN_ME_PASS_ENVIRONMENT` unset. The empty secret above is a placeholder. Keep production flags and `PROVIDER_ENVIRONMENTS` unchanged. The CLI must not use `/api/me-pass/start`, which intentionally refuses requests while `launchFor` lacks a real handoff.

### Behavior to preserve

1. Default to an offline check using injected fetch, dummy credentials and a synthetic response. Require an explicit `--live` for a real request. With missing or placeholder credentials, fail before network access and name only the missing setting. Do not pass secrets as CLI arguments.
2. Reuse `createProvider(settings, options).createAuthCode()` in [provider.mjs](../web/server/me-pass/provider.mjs). Construct CLI-only settings with `appCode`, `secretKey` and the fixed `baseUrl` of `https://mepassportal-open.mec.me/api/portal`. Reject arbitrary hosts and redirects. Keep the normal application allowlist intact. Use the adapter's nonce, timestamp and signature generation.
3. The adapter appends `/customer/openWeb/app/auth/createMiniappAuthCode`. Send one signed POST per live invocation. Use `user_info` for the initial isolated check, matching the [official example](https://mepassportal-open.mec.me/en-US/docs/article_5). Preserve the app's default scope while address-only access remains unconfirmed. Never print or persist the generated code. Discard it after validation.
4. Require HTTP success, business code `200`, a valid `authCode` and positive `authCodeExpireSeconds`. The adapter returns `expiresInMs`. Treat the code as single-use. The published 300 seconds is an example. Respect the returned lifetime and cap it at the earlier valid `expireTime` in milliseconds when available. Reject expired or malformed timestamps. Preserve Guardian's separate ten-minute attempt cap.
5. Output only mode, sanitized status, lifetime and a short failure category. Keep allowlisted business codes server-side. Never dump raw messages, responses, headers, signatures, secrets, authorization codes, tokens or personal data. Return a nonzero exit status on failure.
6. Test offline success, no credentials, malformed or expired responses, redirect, timeout, provider rejection and output redaction. Assert exactly one request to the expected method and path for a simulated live invocation. A normal test run must never contact ME Pass.

| Result | Action |
| --- | --- |
| `200` with valid code and lifetime | Report issuance verified for this registration. Phone authorization and token exchange remain unverified. |
| `CUSTOMER30001` | Check the registered app code and environment. |
| `CUSTOMER30002` | Check the configured secret and request signing inputs without displaying them. |
| `CUSTOMER30003` | Report that authorization is unavailable for this application in this environment. |
| Network failure or unknown provider response | Report the sanitized failure. Avoid automatic retries and continue local tests. |

## 2. Correct the callback parser

**Complete locally.** [attempts.mjs](../web/server/me-pass/attempts.mjs) parses each field separately. [Server tests](../tests/me-pass.test.mjs) cover provider strings, ambiguous outcomes, terminal state transitions and duplicate deliveries. The fake provider now uses a future `expireTime` so it exercises the real expiry checks.

The [English](https://mepassportal-open.mec.me/en-US/docs/article_5) and [Traditional Chinese](https://mepassportal-open.mec.me/zh-TW/docs/article_5) tables agree on string outcomes. The example combines success and manual cancellation. The table below describes Guardian's local behavior. Confirm the actual combinations on a device.

| Synthetic callback for a valid pending code | Expected behavior |
| --- | --- |
| `result=success&used=true`, nonempty token, no cancellation | Validate through `userAuthInfo` exactly once before showing an address. Never authorize from query fields alone. |
| `result=fail` without a cancellation reason | Record `failed` without exchanging a token. |
| `cancelResult=manualCancel` with absent or failed result | Record `cancelled`. Skip the exchange. |
| `cancelResult=timeOutCancel` with absent or failed result | Expire a pending attempt by setting `expires_at` to the current time. The status route derives `expired` from the timestamp. Migration 0032 has no `expired` state. Skip the exchange. |
| Success plus cancellation, success with false or missing `used`, missing success token, duplicate fields or unknown values | Reject as ambiguous or invalid. No exchange or authorization. |
| Existing Boolean fixtures | Accept only explicit, unambiguous spellings. A success with `used=false` is rejected. |
| Repeated delivery, closed attempt or late callback | Preserve the terminal state and prevent a second exchange. Test simultaneous delivery and browser isolation. |

- Parse `used` as QR usage only. Tolerate the documented `&&` separator. Reject repeated parameter names. Validate the stored code digest, expiry and attempt state before changing any record. Preserve atomic claims, bounded request budgets and cookies scoped to the initiating browser. Guard every terminal update against late or competing deliveries.
- For `userAuthInfo`, the query argument named `code` carries the callback's `accessToken`. Validate the decrypted app code, requested scope and wallet address. The schema calls scope a string but the example returns `null`. Test both. Do not silently accept a missing grant for a nonempty requested scope. Discard personal fields and redact query strings.
- Send the token to `userAuthInfo` at most once per attempt. Exchange failure ends the attempt. A stale processing claim must never trigger a second exchange. Require a fresh attempt after an uncertain result. A retried provider callback is separate from a retry of the token exchange.
- A callback must never issue an owner session, approve MCP access or submit a transaction. Keep `guardian_session`, owner consent, local payment signing and ME ID checks unchanged.

## 3. Run and report

**Completed run.** The implementation report records 74 ME Pass tests, 47 MCP tests and `npm run check` with 557 unit tests passing. These counts overlap. The reported live result was `mode=live status=issued lifetime_seconds=120`, exit 0. The offline fixture returns 300 seconds. Run the commands below from the root to check for regressions. See the [full build sequence](ME-pass.md#5-staging-verification-and-rollout) for a fresh checkout.

```powershell
git status --short --branch
node scripts/test-me-pass-auth.mjs
node --test tests/me-pass*.test.mjs
node --test tests/agent-mcp.test.mjs tests/integration/mcp-login.test.mjs
git diff --check
```

The following command is for a future authorized live recheck only, such as a change to the registration. It issues a new code. Skip it in ordinary test runs.

```powershell
node --env-file=.env scripts/test-me-pass-auth.mjs --live
```

Report changed files, test counts, the mode actually run and remaining provider questions. Keep the previous live result separate from any offline rerun.

## 4. Conditions for staging

See the [verification evidence](ME-pass.md#provider-verification-on-21-december-2026) for the registered application and exact callback address. Work through the local checks first. They do not require the app secret or a phone.

### Local follow-up

1. **Correct diagnostic coverage.** [Authorization API section 8](https://mepassportal-open.mec.me/en-US/docs/article_5) lists `CUSTOMER20010`, `CUSTOMER20011`, `CUSTOMER20012`, `CUSTOMER20013`, `CUSTOMER20014`, `CUSTOMER20016`, `CUSTOMER20020` and `CUSTOMER20021`. The current `PROVIDER_CODES` pattern accepts bare `200xx` values and misses the documented prefixed ones. Use an explicit list, retain the documented parameter and application codes and keep unknown values generic. Test a documented code and an unlisted value such as `20015`. Never pass provider messages through to the UI.
2. **Check the deadline at each step.** Use the server's `expiresAt` for the web UI. Test a 120-second response, an earlier absolute expiry, delayed polling and a token exchange that finishes after expiry. The current completion update checks the claim and state but does not recheck expiry after awaiting the provider. Ensure an expired result cannot persist an authorized address. Keep the independent MCP pairing deadline unchanged.
3. **Check scope and readiness.** The CLI requested `user_info` while the web adapter defaults to an empty scope. Confirm the minimum grant and returned scope before choosing the web setting. Cover a missing grant and a mismatched response. Verify `mePassAvailable` stays false if `launchFor` cannot produce a real handoff, even after a gateway is configured.
4. **Rerun section 3 offline.** Report remaining risks. Leave the real environment allowlist empty until the intended host and partner launch contract are confirmed.

### Provider and deployment dependencies

- Confirm whether the gateway that issued the code supports staging and whether separate test credentials are required. The UAT portal timed out. Never infer an authorization host from ME Hub chain 400.
- Obtain the partner launch payload, URI or manual-code handoff from an official example or [provider support](https://mepassportal-open.mec.me/en-US/tech-support/contact-us). Never repurpose the developer login QR. Leave `launchFor` fixture-only until the real format is known.
- Confirm callback authenticity, token-to-attempt binding, scope, terminal callback formats and token retry guarantees. Request signing for code issuance does not authenticate inbound callbacks.
- During an authorized staging rollout, apply migration `0032_me_pass_attempts.sql` and deploy the disabled handler. Expect Guardian's JSON `me_pass_unavailable` on an empty GET while disabled. The current public origin returned an HTML 404. Keep production disabled and follow [section 5](ME-pass.md#5-staging-verification-and-rollout) for rollout.

## Browser contract to preserve

Use private, non-cacheable responses. Browser POSTs require same-origin checks. The provider GET callback is server-to-server and has no browser cookie dependency.

| Route | Contract |
| --- | --- |
| `GET /api/owner/challenges` | Expose only `mePassAvailable` for this feature. Show the option only if configuration and launch are ready. |
| `POST /api/me-pass/start` | Accept only `/owner` or `/connect/mcp` as resume paths. Return pending state, approved launch data, expiry and polling interval. Fail closed when unavailable. |
| `GET /api/me-pass/callback` | Validate and record one result without revealing credentials. |
| `POST /api/me-pass/status` | Return state and minimal validated address only to the browser with the correct `guardian_me_pass` cookie. |
| `POST /api/me-pass/disconnect` | Clear the attempt and cookie independently of wallet sessions and MCP access. |
