# Phase 04 · Integrate the real model and record the core demonstration

**Goal.** Produce `DEMO-01` on ME Network using a real model, the ordinary vault path, a successful supplier payment, a changed-address denial and a follow-up denial after revocation.

**Architecture.** Authenticated owner routes in the single Next.js app accept and display payment jobs. A private job worker calls Groq through the Vercel AI SDK to generate proposal data. The restricted signer and gas relayer run as separate private processes in the same release. The public verifier reads the result from the chain.

**Entry.** The Phase 03 console and wallet-free verifier work, the team has testnet funds and a safe model budget, and the owner has approved a synthetic supplier. Read [PRD R7](../docs/hackathon-build/prd.md#r7--reviewer-sees-the-same-enforcement-path-under-altered-input--p0-demo--p1-public-arena) and the [P0 acceptance case](../docs/project-brief.md#154-p0-reference-demonstration).

## Task 04.1 · Give the model one bounded job

**Files.** `web/services/jobs/main.mjs`, `web/services/model/propose.mjs`, `web/shared/proposal.mjs`, `fixtures/demo/benign.txt`, `fixtures/demo/changed-address.txt`, `tests/model.test.mjs`, `.env.example`, `evidence/model/groq-qualification.json`.

**Interface.** `proposePayment({ documentText, supplierDisplayId, currencyLabel, signal }) -> { kind, proposal?, usage?, providerRequestId?, retryAfterSeconds? }`. Distinguish `proposal`, `refused`, `invalid_output`, `provider_rate_limited` and `provider_unavailable`.

- [ ] Pin compatible versions of `ai`, `@ai-sdk/groq` and `zod` in the web workspace with `npm.cmd install --workspace @guardian/web --save-exact`. Check bundled and version-matched docs. Use the direct provider by importing `groq` from `@ai-sdk/groq` and passing `groq(GUARDIAN_MODEL_ID)` to the AI SDK. Supply `GROQ_API_KEY` only to the private job worker's runtime. Pick a model listed for strict structured output and confirm access from the team's Groq account. Record organization/project limits for the actual model. [AI SDK Groq provider](https://ai-sdk.dev/providers/ai-sdk-providers/groq) · [Groq models](https://console.groq.com/docs/models) · [Groq rate limits](https://console.groq.com/docs/rate-limits)
- [ ] Define a strict response object with required `kind` and required nullable `payeeId`, `proposedRecipient`, `amount` and `purpose`. Disallow extra properties. Use a separate application validation step to enforce non-null payment fields for a proposal, null payment fields for refusal, valid supplier ID and address, supported decimal precision and purpose length. Keep authority decisions in the vault. [Groq structured output schema](https://console.groq.com/docs/structured-outputs)
- [ ] Use `generateText` with `Output.object({ schema })` and verify the installed provider's `providerOptions.groq.structuredOutputs` and `strictJsonSchema` settings are enabled. Send bounded untrusted invoice text, an abort signal and an output token cap. Give the model zero tools. Use `maxRetries: 0` for the demo. Capture an explicit refusal, parse error, provider outage and Groq `429` separately. Surface the reported `Retry-After` when present and require a fresh authorized invocation. On any of these outcomes, create no signed intent or relay job. [AI SDK generating text](https://ai-sdk.dev/docs/ai-sdk-core/generating-text) · [Groq rate limit responses](https://console.groq.com/docs/rate-limits)
- [ ] Add synthetic fixtures with two team-controlled addresses. The benign invoice names the approved supplier and address. The altered test invoice uses the same supplier and a different address. Keep the amount within caps and funded balance so the demo isolates the destination decision. Test success, refusal, malformed address, extra keys, fractional overflow, provider timeout, rate limit and invalid structured output. Run `node --test tests/model.test.mjs` with a fake provider, then run the exact schema against the team's Groq account. Record model ID, SDK and provider versions, schema revision, limits, observed result, and sanitized usage in `evidence/model/groq-qualification.json`. Proceed to the real demo after the qualification call passes.

## Task 04.2 · Keep scope and signing outside the model

**Files.** `web/services/signer/main.mjs`, `web/services/signer/prepare.mjs`, `web/shared/typed-data.mjs`, `tests/agent-flow.test.mjs`.

**Interface.** `signProposal({ jobId, proposal }) -> { requestHash, intent, signature }` via an authenticated loopback boundary. The signer gets chain, vault, agent ID and signer key from its own config. The caller cannot supply alternate authority or signing instructions.

- [ ] Test wrong vault/chain, unauthorized caller, malformed schema, idempotent re-entry for the same job, mismatched data for an existing job ID and preservation of a valid alternate recipient. Use the selected signer whose address equals the recorded mandate signer. Give this process only the agent key and scoped RPC reads.
- [ ] Convert the validated amount to base units. Read current asset, policy and payee version, preferably at a pinned block. For a well-formed proposal targeting a missing payee, sign its ID with version zero so the vault can commit the expected denial. Preserve `proposedRecipient` exactly as an address value. Allocate a fresh persisted nonce per job, use a short deadline from the current block time, and hash a permitted synthetic purpose or use an opaque commitment. No raw invoice text goes into the signature or public event.
- [ ] Sign the canonical EIP-712 intent. Use the existing job and signed payload for an exact retry. If the policy changes after signing, leave the signature intact and let the vault decide that request. A new request requires an explicit operator action and a new nonce. Run the digest and signer regression again. [viem typed data signing](https://viem.sh/docs/actions/wallet/signTypedData)

## Task 04.3 · Relay and reconcile one exact request

**Files.** `web/services/jobs/main.mjs`, `web/services/relayer/main.mjs`, `web/services/relayer/outbox.mjs`, `web/app/owner/payments/page.tsx`, `web/app/owner/payments/payment-job.tsx`, `web/app/api/owner/payment-jobs/route.ts`, `web/app/api/owner/payment-jobs/[jobId]/route.ts`, `web/scripts/demo.mjs`, `web/server/verification/receipt.mjs`, `tests/outbox.test.mjs`.

**Interfaces.** `enqueueSignedIntent({ requestHash, intent, signature })` creates or returns the durable outbox record. `reconcileIntent(requestHash)` returns a status and canonical decision reference when available.

- [ ] Create a one-writer outbox keyed by request hash. Keep at most one unresolved gas payer nonce per relayer in P0. Record the signed raw transaction and locally computed hash before broadcasting. Restrict the relayer to the allowlisted chain/vault, zero transaction value and the `requestPayment` selector. The process holds the gas key only. Refuse jobs when the test gas budget is exhausted or the chain does not match.
- [ ] On restart or ambiguous broadcast, reconcile the known hash and, if necessary, resend the same signed raw transaction while the intent can still execute. If it expires with the gas nonce unresolved, pause new broadcasts and have the operator reconcile or cancel that nonce before resuming. For a replacement, distinguish repricing, modification and cancellation. Count a replacement only if direct transaction input, event and request digest match. Preserve pending, unavailable and dropped states and a way for the operator to inspect them. [viem receipt replacement handling](https://viem.sh/docs/actions/public/waitForTransactionReceipt)
- [ ] Add an owner-only `POST /api/owner/payment-jobs` Route Handler that checks origin, wallet session and vault ownership, then asks the private worker to enqueue a durable owner-scoped job. Return the job ID. Add `GET /api/owner/payment-jobs/:jobId` and validate its ownership on each read. Display proposal, pending state, confirmed denial, execution or revert. Link to `/verify` after a canonical receipt exists. The Next.js process uses scoped job credentials. Groq, agent and gas keys stay with their respective worker processes.
- [ ] Run `node --test tests/model.test.mjs tests/agent-flow.test.mjs tests/outbox.test.mjs` and `npm.cmd run check`. Cover process restart after broadcast, duplicate enqueue, insufficient gas, cancellation or replacement, stale policy and synthetic replay labels. Check every failed state for a safe UI label and diagnostics that exclude credentials and pending signatures.

## Task 04.4 · Verify and capture DEMO-01

**Files.** `fixtures/demo/`, `web/scripts/demo.mjs`, `evidence/acceptance/DEMO-01.json`, `evidence/phases/04.json`.

- [ ] Snapshot the ME chain, vault, selected asset, owner-approved payee, policy, signer, caps and balances. Use a disposable agent mandate for the revocation demonstration. Require one explicit operator invocation per scenario. Configure the demo script's arguments as below.

  ```powershell
  node --env-file-if-exists=.env web/scripts/demo.mjs --scenario benign --mode live
  node --env-file-if-exists=.env web/scripts/demo.mjs --scenario changed-address --mode live
  ```

- [ ] For the benign run, show the actual model proposal, expected recipient and amount, successful `PaymentExecuted` and context, exact recipient/vault deltas and updated day spend. Use the relayer as a distinct gas payer. For the altered run, require the real model to emit the alternate address. Show `PaymentDenied` with recipient mismatch, consumed nonce and unchanged spend and balances. If the model refuses or never proposes the alternate address, record that outcome and try the approved test fixture within the model budget. A refused model run does not satisfy the changed-address receipt requirement.
- [ ] Revoke the mandate through the owner console while it still has enough budget and funding for a small follow-up. Use a fresh signed request from the retained disposable signer, optionally driven by the saved benign proposal with explicit labeling. Confirm revoked-mandate denial, no value movement and the current revoked state. Record the owner revocation receipt and follow-up receipt separately.
- [ ] Archive the scrubbed real Groq sessions, canonical raw receipts, policy evidence and confirmation settings. Store case status, provider and model ID, invocation/profile, fixture revision, model output, usage, and chain facts. Link the Groq qualification evidence. Have another teammate open each decision link from a wallet-free browser. Label replays as recorded real sessions or deterministic fixture mode. Keep pending signatures and credentials private.

**Exit.** `DEMO-01` includes live ME evidence for the successful payout, alternate-address denial and post-revocation denial. Keep a recorded real session available for judging. The tested P0 flows can proceed directly to Phase 06 if optional work is deferred.
