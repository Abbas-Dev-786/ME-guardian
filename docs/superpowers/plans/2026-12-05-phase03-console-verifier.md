# Phase 03 Console and Verifier Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans. Steps use checkboxes.

**Goal:** Deliver the owner console, synthetic-invoice payment path, and wallet-free public verifier in the existing Next.js app.

**Architecture:** Extend existing owner session and identity modules, adding owner-only enrollment, vendor proof, vault control, and idempotent synthetic-invoice payment flows. A restricted agent signer and distinct relayer submit only the fixed `GuardianVault.requestPayment()` call. Build canonical, read-only verifier endpoints and pages from the Phase 02 deployment/ABI, keeping decision-time and current state separate.

**Tech Stack:** Next.js 16.4.6 App Router, React 19, TypeScript/JavaScript, viem, Node SQLite, Tailwind v4, existing shadcn primitives.

**Spec:** `docs/superpowers/specs/2026-12-05-phase03-console-verifier-design.md`; normative behavior from `plans/03-console-verifier.md`, `docs/project-brief.md`, and `docs/hackathon-build/prd.md`.

## Global Constraints

- Owner APIs check wallet session, exact origin for writes, and current configured vault owner.
- Public verification is GET-only, sanitized, allowlisted, and read-only.
- Do not publish raw ME IDs/DIDs, private proofs, personal invoice data, or private diagnostics. Do not show a positive identity badge without a matching observation.
- Owner keys stay in the wallet; issuer and database access stay server-side.
- Payment operation IDs are stable across retries and restarts. Changed payload under an existing ID is a conflict. Agent signer and gas relayer are separate scoped identities; neither has owner, vendor, or attester credentials.
- Payment intents derive authority fields from live chain reads. Invoice input may propose only payee ID, recipient, amount, and bounded purpose; it cannot select vault, chain, agent, asset, policy version, nonce, signer, or relayer.
- The payment path uses synthetic invoice data and the actual Phase 02 vault. It demonstrates one allowed payment, a changed-recipient denial, and a fresh post-revocation denial. No model call is required.
- Use the Phase 02 deployment, ABI, typed-data schema, and reason codes.
- Distinguish confirmed decisions from pending, reverted, replaced, orphaned, and unavailable results.
- ID-04 remains deferred until its wallet-free hosted review is completed by a human.

## Review Focus

- Stale/replaced receipt or reorg: never render a noncanonical receipt as final.
- Same-block owner mutation: historical event context remains stable while current state updates separately.
- User-controlled supplier labels and proof strings: render as text and enforce exact typed-data bindings.
- Wallet account/chain switches during signing: invalidate session/confirmation and require reconfirmation.
- RPC/identity outage: show explicit unavailable evidence and preserve owner recovery path.
- Frozen vault: block authority-expanding operations while preserving owner revoke and recovery.
- Same-block incoming payment and unrelated credit: separate transaction movement from net balance delta and label evidence source.

---

### Task 1: Centralize owner authorization and storage

**Files:** `web/server/owner/*`, `web/server/storage.mjs`, `web/app/api/owner/*`, `tests/http.test.mjs`.

- [ ] Consolidate bounded JSON, request-origin, session, current-owner, no-store, and request-id handling for owner routes.
- [ ] Add transactional SQLite migrations for owner challenge/session, vendor challenge, and verified proof state without storing reusable owner keys.
- [ ] Protect owner pages before rendering and redirect unauthenticated users to `/owner` sign-in.
- [ ] Keep server modules marked `server-only`; use Node runtime where SQLite/SDK/private services are used.

### Task 2: Owner sign-in and agent enrollment

**Files:** `web/app/owner/*`, `web/app/api/owner/challenges/route.js`, `sessions/route.js`, new `claims/route.js`, `web/server/identity/*`.

- [ ] Connect wallet from client event; enforce configured chain and bind challenge to address, chain, origin, nonce and expiry.
- [ ] Consume challenge once and issue opaque HttpOnly/SameSite=Strict cookie, Secure on HTTPS.
- [ ] Resolve live ME association in the worker; distinguish missing, mismatch, outage, and historical observation.
- [ ] Issue current-epoch one-hour claim only after fresh exact association; sign enrollment transaction in wallet and confirm mandate/claim readback.
- [ ] Render claim freshness separately from active mandate authority.
- [ ] Display exact trusted-attester headline only for matching evidence, with separate observation time, issuer/epoch/claim history, current restrictions, and assurance fields. Missing, mismatched, stale, and outage states receive no positive identity styling.
- [ ] Keep raw ME identifiers and private or personal evidence out of public responses and pages.

### Task 3: Payee proof and approval

**Files:** `web/app/owner/payees/*`, `web/app/api/owner/vendor-challenges/route.js`, `web/app/api/vendor/proofs/route.js`, `web/server/vendor/proofs.mjs`, `web/shared/typed-data.mjs`.

- [ ] Normalize buyer supplier IDs and persist display string plus deterministic Keccak ID.
- [ ] Implement `GuardianVendorRegistration` EIP-712 challenge, bind buyer/vault/payee/address/chain/nonce/deadline/version, validate required signer roles, and consume once.
- [ ] Persist raw proof privately and expose only sanitized proof status/digest.
- [ ] Decode the candidate approval transaction and compare chain, target, selector, all arguments, and value immediately before wallet signing.
- [ ] Confirm receipt and read back payee version; replacement requires revocation and fresh proof.

### Task 4: Vault controls and receipt reconciliation

**Files:** `web/app/owner/vault/*`, `web/app/owner/format.ts`, `web/shared/asset.mjs`, owner APIs as required.

- [ ] Read owner, vault, chain, asset, mandate, payees, policy, chain timestamp, and UTC-day spend.
- [ ] Show per-payment cap, aggregate per-asset UTC-day cap, and successful spend; explain 00:00 UTC reset, no spend for pending/denied intents, and preservation through policy/freeze changes.
- [ ] Implement exact-precision native/token deposit flows with receipt and asset movement reconciliation.
- [ ] Implement confirmed cap changes, payee/mandate revoke, freeze/unfreeze and recovery; show full transaction details and read back state.
- [ ] While frozen, block enrollment, payee approval and cap changes; keep payee/mandate revocation and recovery available.
- [ ] Keep recovery usable if identity/model services are unavailable.

### Task 5: Idempotent synthetic-invoice payment path

**Files:** `web/app/owner/payment-console.jsx`, `web/app/api/owner/payment-operations/route.js`, `web/app/api/owner/payment-config/route.js`, `web/server/payments/signer.mjs`, `web/server/payments/relayer.mjs`, `web/shared/typed-data.mjs`.

- [ ] Add a bounded owner-only operation API. `POST /api/owner/payment-operations` accepts a client-generated operation ID plus only payee ID, proposed recipient, decimal amount, and bounded purpose. Persist a canonical payload hash and `queued` operation atomically before replying. Same ID/same payload returns the existing operation through concurrent retries and restart; same ID/different payload returns `409`. `GET /api/owner/payment-operations/:operationId` returns the non-cacheable private status. Enforce the current session, owner, exact origin, fixed deployment and rate limits.
- [ ] Read the configured chain's vault owner, current mandate, owner vault, supported asset, policy version, active payee record/version and current UTC timestamp. Use integer decimal conversion and enforce configured maximum request/input lengths. Never accept authority or policy fields from invoice/browser input.
- [ ] Create a unique nonce and short exclusive deadline. Construct the exact typed `PaymentIntent` with the current agent signer, mandate ID, asset, payee ID/version, proposed recipient, amount in base units, policy version and purpose hash. Persist the complete intent and digest before invoking the signer. Enforce signer address equals the current mandate signer. The restricted signing process signs only persisted, eligible operations; it cannot change payload or call owner functions.
- [ ] The gas-funded relayer submits only the signed intent to `requestPayment` at the fixed allowlisted vault. Verify chain, destination, selector, digest, and operation binding before broadcast. Persist the transaction hash before returning. Retries reuse the operation and transaction; replacements remain attached to one operation. Never expose signer keys, provider diagnostics or personal invoice text to the browser.
- [ ] Reconcile canonical receipt and vault logs. Only `PaymentExecuted` means payment success; a successful receipt with `PaymentDenied` means confirmed denial and no transfer; revert, duplicate nonce, pending, replaced, dropped, orphaned, and unavailable remain distinct. Confirm exactly one decision and matching context for the digest. Reconcile token transfer logs or native traces when available and label weaker movement evidence.
- [ ] Build the synthetic invoice screen with an approved-recipient preview and explicit altered-address mode. Record three distinct fresh operations: exact approved recipient executes; same payee ID plus changed recipient is denied with recipient mismatch and no movement; after mandate revocation a new intent is denied as revoked. Display status, amount, payee label, proposed and approved addresses, request hash, nonce reference, transaction, receipt, decision reason, and exact movement source. Provide copyable verifier links.
- [ ] Repeated submit after a lost response or reload resumes the persisted operation without another signature or transfer. A separate intentional payment creates a fresh operation ID. Idempotency does not imply invoice-level uniqueness.

### Task 6: Canonical public verifier

**Files:** `web/app/verify/*`, `web/app/api/verify/config/route.js`, mandate and decision routes, `web/server/verification/*`.

- [ ] Validate fixed deployment allowlist and sanitize public response shapes.
- [ ] For receipt reads, verify transaction/receipt, canonical block hash and configured confirmation rule; decode intent from calldata, verify typed digest, and require exactly one matching decision/context from configured vault.
- [ ] Handle pending, replaced, dropped, reverted, orphaned, missing/ambiguous context and unavailable RPC distinctly.
- [ ] Label movement evidence by source (transaction logs, trace, isolated transaction measurement, or unverified block-level observation) and show source block range for net balance deltas.
- [ ] Render decision-time context separately from live current state, and show raw receipt/explorer references.
- [ ] Mark native movement unverified when only block balance data is available; use exact logs/trace where valid.

### Task 7: Same-block and release evidence

**Files:** `tests/*`, `tests/integration/*`, `evidence/acceptance/*`, `evidence/phases/03.json`.

- [ ] Add HTTP/security tests, owner tests, payee tests, vault console tests, verifier tests, same-block and outage checks required by the phase spec.
- [ ] Run unit tests, checks, build, app smoke, local chain same-block/reorg scenarios.
- [ ] Record each phase check with source revision, command, environment, result and artifacts.
- [ ] Obtain a human owner workflow and wallet-free verifier walkthrough; record keyboard-only and narrow-screen observations.
- [ ] Leave final Phase 03 status in progress if hosted HTTPS review, live wallet exercise, or human walkthrough remains.
