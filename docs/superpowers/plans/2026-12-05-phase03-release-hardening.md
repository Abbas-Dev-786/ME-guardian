# Phase 03 Release Hardening Plan

**Goal:** Close the remaining runtime isolation and transaction reconciliation gaps in Phase 03, then leave a precise release checklist for wallet and reviewer evidence.

**Architecture:** Run the agent signer and gas relayer as separate loopback-only Node services with separate role environment files. Each service reads only persisted payment-operation records and validates its own narrow authority before signing or broadcasting. Persist the relayer nonce and transaction hash before returning; reconcile canonical receipts, same-nonce replacements, and provably dropped transactions without guessing when the RPC cannot establish a state.

**Tech Stack:** Node.js 24, Next.js 16.4.6 Route Handlers, viem 2.58.8, SQLite, built-in Node HTTP.

**Spec:** `plans/03-console-verifier.md`, `docs/superpowers/specs/2026-12-05-phase03-console-verifier-design.md`.

## Global Constraints

- The Next.js process receives no agent or relayer private key.
- The signer accepts only an operation ID and owner, reads the exact prepared operation from SQLite, and signs only after checking chain authority and request digest.
- The relayer accepts only an operation ID and owner, reads the signed persisted operation, sends only `requestPayment` to the configured vault, and uses an operation-persisted nonce.
- Worker HTTP listeners bind to loopback and authenticate with role-specific bearer tokens; request bodies are bounded.
- A receipt is final only after canonical block-hash and confirmation checks. A replacement or dropped status requires positive sender/nonce evidence; otherwise show `submission-unknown`.
- Do not submit transactions, publish, or claim live acceptance without owner wallet action and human review.

## Review Focus

- Worker request attempts to select arbitrary vault, chain, mandate, intent, or calldata.
- Process restart between nonce allocation, transaction signing, broadcast, and hash persistence.
- Concurrent operations racing for one relayer nonce.
- Same nonce mined with a different transaction, including self-cancel/replacement.
- RPCs without transaction-pool inspection support; preserve uncertainty instead of guessing dropped.
- Reorg between receipt observation and final response.

## Task 1: Role-isolated signing and relaying

**Files:** `web/server/payments/signer-service.mjs`, `relayer-service.mjs`, `worker-http.mjs`, worker clients, package scripts, `.env.example`, local role env files.

- [x] Move agent and relayer secrets out of the Next.js `.env` and into separate ignored role files.
- [x] Expose separate loopback services with distinct auth tokens and bounded JSON.
- [x] Make the signer load and validate the canonical persisted operation before it signs; persist the signature atomically.
- [x] Make the relayer validate the persisted signature and fixed transaction target, allocate a unique persisted nonce, and broadcast only the stored request.
- [x] Document startup, restart, and health-check commands without printing secrets.

## Task 2: Durable transaction identity and reconciliation

**Files:** `web/app/api/owner/payment-operations/route.js`, `web/server/payments/relayer-service.mjs`, shared reconciliation code, `web/app/owner/payment-console.jsx`.

- [x] Persist the operation payload, signed intent, relayer address, nonce, initial broadcast block, transaction hash, and lifecycle timestamps before responding.
- [x] Move unknown-submission recovery outside the known-hash-only branch.
- [x] Find mined replacements by sender and nonce; associate only if the calldata digest matches the stored request, otherwise report `replaced` with the replacement hash.
- [x] Use transaction-pool evidence for pending replacements and dropped classification. If unsupported or inconclusive, keep `submission-unknown`.
- [x] Preserve canonical receipt, exact decision/context, movement evidence, and reorg checks for original and replacement hashes.
- [x] Render explicit submitted, confirming, executed, denied, reverted, replaced, dropped, orphaned, and uncertain states.

## Task 3: Release evidence and final checks

**Files:** `plans/03-console-verifier.md`, `evidence/phases/03.json`, release runbook.

- [x] Mark code-only tasks against the implemented routes and UI without marking live acceptance complete.
- [x] Record the production build and static diff check.
- [x] List wallet-signed funding, supplier proof, three live payment scenarios, hosted verifier review, keyboard/narrow-screen walkthrough, and human reviewer as explicit pending evidence until performed.
- [x] Confirm ID-04 remains deferred and no real transaction was submitted by the implementation.

**Verification note:** These checkboxes record implementation and local production build/runtime checks. They do not indicate the pending live wallet, hosted verifier, automated test suite, or human walkthrough acceptance. See `evidence/phases/03.json`.
