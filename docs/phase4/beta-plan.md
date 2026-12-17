# Phase 4 multi-user beta plan

Scope: a limited beta of the multi-user release on Meta Earth Hub testnet (chain 400), native MEC only, test assets only (decision D7, plan decision 7). No real funds, no real invoices.

This plan serves the Phase 4 exit in `docs/multi-user-platform-plan.md`:

> New users complete onboarding without operator edits to environment variables; privacy-safe records and live testnet evidence support every product claim.

Sources: `docs/multi-user-platform-plan.md`, `docs/phase0/01-decisions.md`, `docs/phase0/03-tenant-data-model.md`, `docs/phase0/04-threat-model.md`, `docs/phase2/README.md`, `docs/phase2/rollout.md`, `docs/phase3/README.md`, `docs/cloudflare-staging.md`, `docs/phase03-release-runbook.md`, `docs/testnet-setup.md`. **Recommendation** marks advice that no decision record requires. **Not in the repo** marks something the repository does not settle.

Companion documents: [`incident-runbook.md`](incident-runbook.md) and [`key-rotation-runbook.md`](key-rotation-runbook.md).

## 1. Shape of the beta

| Item | Value | Basis |
| --- | --- | --- |
| Chain and asset | Chain 400, native MEC | D7 |
| Funds | Test funds only. Participants use faucet MEC (2 test MEC per address per day, `docs/testnet-setup.md`). | Plan |
| Relayer | One shared address, one unconfirmed transaction at a time | D4 |
| Participants | **Recommendation:** at most 5 active tenants. Plan decision 4 says to revisit the shared relayer when the beta has more than a few active tenants. The D4 global gas budget covers about 33 tenants at full use, which is a gas figure and not a safety figure. | Plan, D4 |
| Duration | **Recommendation:** 2 to 3 weeks of participant activity inside the plan's 4 to 6 week estimate for Phase 4, plus the review window. | Plan |
| Invoices | Synthetic only. Invoice text is sent to Groq. The jobs store keeps only `input_hash`. | `docs/phase0/03-tenant-data-model.md` |
| Environment | **Not in the repo:** which deployment hosts the beta. Staging runs payments with no funded keys and no Groq key (`docs/phase2/rollout.md`). Production has not been released with the multi-tenant config. Decide one, and record it as entry criterion E1. | |

Roles to name before the first participant joins (**Not in the repo**: the people): beta lead, operator on call, second operator, admin key holder, participant liaison, independent reviewer. The reviewer must not be the author of the Phase 2 or Phase 3 code.

## 2. Entry criteria

All items must be true before the first participant is invited. Each maps to one half of the Phase 4 exit.

**Exit half A: onboarding needs no operator edits to environment variables.**
**Exit half B: privacy-safe records and live testnet evidence support every product claim.**

| ID | Criterion | Exit half | State in the repo docs (to re-check before the beta) |
| --- | --- | --- | --- |
| E1 | The beta environment is chosen and recorded. Its Workers, D1 databases and public config are listed in the change log. | A | Open. See section 1. |
| E2 | Multi-tenant release deployed there: `GUARDIAN_PLATFORM_JSON` set, no pinned owner, issuer key only on the identity Worker (`docs/phase2/rollout.md` steps 4 and 5). | A | Staging: done. Production: not done. |
| E3 | Migrations through `0020` applied on the beta database, with a Time Travel bookmark recorded before each batch. Includes `0020_platform_control.sql`. | A | The rollout records 0013 to 0017 on production. 0018 to 0020 are not recorded as applied there. |
| E4 | Registry set-1 verified on chain: `admin()` equals the recorded dedicated admin address; the issuer is registered (`issuers(issuerId)`); the factory address, factory runtime hash and vault creation-code hash match the manifest. | B | Issuer registration recorded 2026-12-16. Re-verify on chain. |
| E5 | Original vault's `GUARDIAN_AGENT_ID` in the public config matches the active mandate (`docs/phase3/README.md` records the drift). | A | Open on production. |
| E6 | A participant can create a vault, enroll an agent, set caps, add a payee and fund it from the product, without anyone editing an environment variable or Wrangler config. | A | Built: the owner page creates the vault through the factory (`web/app/owner/create-vault.jsx`) and shows a setup checklist read from chain state (`GET /api/owner/onboarding`). Not yet exercised by a participant. |
| E7 | Agent integration instructions exist: how an external signer fetches the typed data, signs it, and posts `{ requestHash, signature }` to `POST /api/agent/payment-signatures`. | A | Built: `docs/phase4/agent-integration.md`, the helper `web/shared/agent-client.mjs` and the example `web/scripts/agent-pay.mjs`. The agent can also start a payment itself (`POST /api/agent/payment-requests`). Tested on Anvil in `tests/integration/tenant-agents.test.mjs`. |
| E8 | A funded shared relayer (above the D4 per-transaction requirement, with margin) and, if proposals are in scope, a Groq key on the jobs Worker. | A | Not in the repo. |
| E9 | The platform stop switch works: set, observe 503 on preparing a payment, clear, observe recovery. Drill recorded (`incident-runbook.md`, section 2). | B | Built (migration 0020) and tested on Anvil. Drill done on staging 2026-12-16 (`evidence/phase4/staging-smoke.json`). |
| E10 | The scheduled Worker `guardian-ops` (`web/cloudflare/ops-wrangler.jsonc`; retention runs in the daily 03:00–03:05 UTC window of its 5-minute cron) is deployed and has run once, with before and after row counts recorded against the rules in `docs/phase0/03-tenant-data-model.md`. The jobs rule (`proposal_json` after 90 days) runs from the jobs Worker's private `/retention` route (`runJobsRetention`), called daily by `guardian-ops`, because only the jobs Worker binds `guardian-jobs`. | B | Built and tested (`tests/retention.test.mjs`). Deployed on staging (`guardian-retention-staging`, and the jobs Worker cron); first run not yet recorded. |
| E11 | Two-owner check recorded in `evidence/` (`docs/phase2/rollout.md` step 6): each owner sees only its own vault, cross-vault requests return 403, the verifier shows each vault's owner. | B | The rollout names `evidence/phase2/staging-two-owner.json`. The file is not in `evidence/` today. |
| E12 | A live two-tenant payment run on chain 400: allowed payment, denial, freeze, revoke, replace, retry, recovery, with two funded owner wallets that each have an ME ID association. | B | Open in `docs/phase3/README.md`. Uncommitted files (`web/scripts/agent-pay.mjs`, `web/shared/agent-client.mjs`, `web/app/api/agent/payment-requests/`) suggest work in progress. Re-check before the beta. |
| E13 | Drills done and recorded: stuck nonce (cancel path), relayer out of gas, one-extra-mandate, D1 restore on a copy, key rotation of a service token. | B | This runbook set is new. No drill is recorded. |
| E14 | Monitoring and alerts exist for the signals in section 7. Logs and traces are enabled on all Workers (D9). | A | D9 is done. Alerting is **Not in the repo.** |
| E15 | Participant materials exist: test-assets-only notice, what Guardian stores and for how long (retention table), what an immutable owner key means, how to freeze, revoke and recover, whom to contact. | B | Not in the repo. |
| E16 | An independent reviewer is engaged, has the scope in section 6, and holds no production secrets. | B | Not in the repo. |
| E17 | CI passes on the beta commit: `npm run check`, `npm run build`, `forge fmt --check`, `forge lint --deny warnings`, `forge build`, `forge test` (`.github/workflows/test.yml`), plus the tenant isolation tests under `tests/integration/` and `tests/arena-isolation.test.mjs`. | B | Re-run on the beta commit. |

Do not invite anyone while an entry criterion is open. Record each one as met, with a date and a link to its evidence.

## 3. Participant onboarding

Participants are invited one at a time. Each session is observed by the participant liaison, who writes down every point where the participant is confused or needs help. The liaison may answer questions. The liaison may not edit environment variables, Wrangler config or database rows for the participant. If that is needed, the step fails the exit test and goes into the log as an operator intervention.

### What a participant brings

- A wallet they control (their own key). It becomes the vault owner and cannot be changed (`GuardianVault.owner` is immutable).
- Test MEC and a testnet ME ID association from the Meta Earth faucet (`docs/testnet-setup.md`). The ME ID check passes only for an address that is linked to an ME ID record.
- An agent signer they control. Guardian holds no tenant agent key (D2).
- Synthetic invoices. No real supplier data.

### Steps

| # | Step | What happens in the product | Participant checks |
| --- | --- | --- | --- |
| 1 | Read the test-assets-only notice and the retention table. | Nothing stored. | They understand that a lost owner key means a lost vault, and that the platform is not a custodian. |
| 2 | Connect the wallet and sign a fresh origin-bound challenge. | `POST /api/owner/challenges`, then `/api/owner/sessions`. | The session shows their wallet only. |
| 3 | Run the ME ID check. | `/api/owner/association`. A lookup costs the shared budget: 6 per wallet per minute. | The result states what the check does and does not prove. |
| 4 | Create a vault through the factory. | `createVault` on the pinned factory; the vault owner is the caller. The indexer finds the `VaultCreated` event and stores the vault in `tenant_vaults` after verifying it on chain. | The vault appears in the vault picker (`GET /api/owner/vaults`). **Open:** in-app creation (E6). |
| 5 | Enroll an agent signer with a name and a mandate expiry. | Claim from the identity Worker (`/api/owner/claims`), then `enroll` and activate (`/api/owner/enrollments`, `/activate`). | **Recommendation:** use a short expiry. The mandate list shows one active mandate. |
| 6 | Set per-transaction and daily caps, and an optional review threshold. | Owner transactions; `/api/owner/payment-config`. | The caps are read back from chain. |
| 7 | Add a supplier: sign the registration challenge, show the full payout address, approve the payee. | `/api/owner/vendor-challenges`, `/api/vendor/proofs`, `approvePayee`. | They read the full address and the payee version. |
| 8 | Fund the vault with test MEC. | Owner deposit (`depositNative`). | The balance matches chain state. |
| 9 | Request a payment with the user-managed agent. | The owner prepares the payment (`POST /api/owner/payment-operations`, status `awaiting-agent-signature`). The agent signs the typed data and posts it to `POST /api/agent/payment-signatures`. The shared relayer submits it. | The status reaches `confirmed-executed`. The payee received the amount. |
| 10 | Open the verifier link without a wallet. | `GET /api/verify/decisions/{txHash}`. | The page shows the decision, the vault, the owner and the agent. It shows no invoice text, no identity evidence and no signatures. |
| 11 | Trigger a denial: an over-cap amount, or a changed recipient. | The vault denies with a reason code. No funds move. | The denial reason is understandable. |
| 12 | Drill: freeze, revoke the mandate, recover a small amount, unfreeze. | Owner transactions. Recovery works while frozen. | Each step is confirmed on chain. |
| 13 | Optional: propose a payment from a synthetic invoice with the model. | `/api/owner/payment-jobs`. The proposal only fills the form. The owner confirms separately. | They know the invoice text goes to Groq. |
| 14 | Leave the beta: recover remaining funds, revoke mandates. | Owner transactions. | The vault holds zero balance. |

An operator never needs to set a variable for steps 1 to 14. If one does, record it as an intervention.

## 4. Evidence per product claim

Every claim the beta makes has to have evidence that a reader can check. The table is the claims register. A claim without an evidence item in the last column is not made.

### Pattern

- **Read-only checks against a deployment:** follow `scripts/staging-phase3-smoke.mjs`. It sends no transaction and uses no key. It writes `evidence/phase3/staging-smoke.json` as `{ checkedAt, deployment, checks: [{ name, pass, ... }] }`. For chain claims, `scripts/verify-platform.mjs` (in the working tree) is the equivalent: it checks the manifest against chain 400 and writes `evidence/phase4/platform-claims.json`. **Recommendation:** add a second read-only script for the app routes (tenant refusals, public views), writing `evidence/phase4/beta-check.json`. `.guardian/staging-check.mjs` is the author's earlier private pattern. It sits outside the repository and was not read for this plan.
- **Chain evidence:** record the transaction hash, block number and block hash, the decision from the verifier, and the receipt. `evidence/acceptance/*.json` and `evidence/phases/03.json` show the field set in use: `id`, `tier`, `owner`, `status`, `scope`, `revision`, `recordedAtUtc`, `command`, `exitCode`, `environment`, `expected`, `observed`, `tests`, `artifactRefs`. Use the same shape under `evidence/phase4/`. Use `scope` to say exactly what the record does and does not prove, as the existing records do.
- **Privacy rule for evidence:** pseudonymous participant IDs (P1, P2, ...). Keep the mapping to wallet addresses outside the repository. Never record session tokens, invoice text, private ME ID evidence, supplier signatures, keys or tokens. Evidence for one participant must not contain another participant's data.

### Claims register

| ID | Claim | Evidence to collect | Source and method | Passes when |
| --- | --- | --- | --- | --- |
| C1 | A new user completes onboarding without operator edits to environment variables. | Per participant: the step log, timestamps, and a count of operator interventions by type. | The liaison's log (section 5). Diff of deployed public config and secret names before and after each session (`npx wrangler secret list`, deployed vars). | Zero interventions that change env vars, secrets or Wrangler config, for every participant. |
| C2 | Each owner can reach only its own vault. | Cross-tenant negative cases: A reads B's vault, operation, job, agent list and supplier proof, and gets 403 or 404. | `tests/integration/tenant-isolation.test.mjs`, `vault-access.test.mjs`, `tenant-agents.test.mjs` for local proof. Live: the step 4 check in `docs/phase2/rollout.md` (`GET /api/owner/vault` with `x-guardian-vault` set to the other tenant's vault) between two beta participants, recorded under `evidence/phase4/`. | Every request returns the expected refusal, with the same message for "no vault" and "someone else's vault". |
| C3 | A payment executes only under the owner's policy and the agent's mandate. | Allowed payment; over-cap denial; changed-recipient denial; revoked-mandate denial. Transaction hashes with decision events. | Live runs on chain 400, shown through `GET /api/verify/decisions/{txHash}`. Pattern: the three Phase 03 scenarios in `docs/phase03-release-runbook.md`. | Each decision reads as expected, with `PaymentExecuted` or `PaymentDenied` and the reason code. |
| C4 | An agent in vault A cannot act on vault B. | Agent of A signs for B: refused by the app, and reverts `InvalidRequest` when sent directly. | `tests/integration/tenant-agents.test.mjs` (local, Anvil). Live: a direct call to B's vault with A's signed intent, recorded. | Revert or denial, no balance change. |
| C5 | One active mandate per vault is enforced in the app, and extra mandates are detected and shown. | A second mandate enrolled directly on chain; the app returns 409; both mandates are listed; signing resumes after revoke. | `scripts/staging-phase3-smoke.mjs` for the public list. Live direct-enrollment run on a beta vault. | `activeCount` equals 2, preparation returns 409, `activeCount` returns to 1 after revoke. The claim must also say that a direct request from the extra mandate can still pass. |
| C6 | Replacing an agent revokes the old mandate in the same transaction. | `enroll` with `replacesAgentId`; old mandate revoked; old signed intent denied `MANDATE_REVOKED`. | Transaction receipt and verifier. | Both events in one transaction. |
| C7 | The owner can freeze and recover independently of the agent and of Guardian. | Freeze, then a payment attempt denied; `recover` while frozen; unfreeze. | Owner transactions per participant (onboarding step 12). | Funds back at the chosen address; no operator action involved. |
| C8 | The shared relayer cannot block other tenants for more than the documented timeout. | A stuck transaction cancelled at the deadline plus 120 seconds and the next tenant's payment succeeding. | Local only today: `tests/relayer-cancel.test.mjs`, the dropped-transaction case in `tests/integration/tenant-agents.test.mjs`. **No live evidence exists.** | Either record a live case on testnet or limit the claim to "tested locally on Anvil". |
| C9 | Relayer gas is budgeted per vault and globally. | `tenant_gas_ledger` rows for each vault and day; a refusal when a budget is full. | Query in `incident-runbook.md`, section 6b; `web/server/payments/tenant-gas.mjs` limits (3e10 wei per vault, 1e12 wei global per UTC day). | Reserved plus spent never exceed the limits, and a full budget refuses before a nonce is reserved. |
| C10 | ME ID lookups are rate-limited per wallet and globally. | 7 lookups from one wallet in a minute: the 7th is refused. 121 global. | `tests/integration/tenant-isolation.test.mjs` (local). Live: one wallet, recorded. | The refusal matches the limits (6 per wallet per minute, 120 per minute global). |
| C11 | The web app holds no issuer key. | `secret list` for the app and the identity Worker. | `npx wrangler secret list -c web/wrangler.jsonc` and `-c web/cloudflare/identity-wrangler.jsonc`. Config test from threat T8. | Key listed on the identity Worker only. |
| C12 | Private Workers have no public route. | Worker configs and a failed external request. | `workers_dev: false`, `preview_urls: false` in each private config. External request to each Worker URL fails. | All four private Workers unreachable from outside. |
| C13 | Public views and logs contain no private data. | Public JSON from the verifier and mandate routes; Worker logs sampled during the beta. | Inspect `GET /api/verify/*` responses for `private_evidence`, signatures, proposal text, invoice text. Search a log sample for tokens, keys and addresses of participants beyond what the code prints. | None found. Existing privacy assertions pass per tenant. |
| C14 | Data is deleted on schedule. | Before and after row counts per retention rule. | `guardian-ops` run, then queries against the tables in the retention list (`docs/phase0/03-tenant-data-model.md`). | Every table matches its rule: sessions 7 days after expiry, challenges 1 day, lookup windows 1 hour, private evidence per its rule, proposals 90 days after final state. |
| C15 | The platform can be paused and restored. | Stop switch drill; D1 restore on a copy. | `incident-runbook.md`, sections 2 and 11. | 503 while paused; normal after clear; restored copy matches chain-checked counts. |
| C16 | The deployed contracts are what the manifest says. | Factory, registry and vault bytecode hashes; `admin()`; `issuers()`; asset and owner of each tenant vault; sizes under the EVM limits. | `node scripts/verify-platform.mjs` against `deployments/platform-live-me.json`; `forge build --sizes`. The independent review repeats them (section 6). | Every value matches. `admin()` equals the recorded admin address. |
| C17 | The identity claim cannot be forged by the web app. | A claim signed only by the issuer; a claim for a wallet that owns no approved vault is refused. | `tests/integration/claim-signer.test.mjs`; live refusal for a wallet with no vault. | Refusal text "Wallet does not own an approved vault". |

If a claim cannot be backed by live testnet evidence, narrow the claim to what the evidence shows, and say which evidence is local only.

### What the beta must not claim

These come from the accepted risks (`docs/phase0/04-threat-model.md`). State them wherever the claims appear.

- A shared relayer can block other tenants for up to about 12 minutes per stuck transaction.
- Direct contract calls can bypass the app's one-mandate rule. The vault's caps bound the loss.
- Registry quarantine is global. One quarantine suspends every mandate enrolled under that issuer epoch.
- The registry admin is one immutable key. Losing it ends issuer rotation on that set. Stealing it allows forged claims and mass quarantine, not theft of vault funds.
- The vault owner is immutable. A lost or stolen owner key cannot be repaired.
- Cloudflare D1 tokens cover the whole account, and staging shares the production account.

## 5. Feedback collection

Collect structured feedback at three points: at the end of each onboarding session, after the participant's first payment, and at exit. Record nothing private.

| Data | How | Use |
| --- | --- | --- |
| Step log: start and end time per onboarding step, failures, retries | Liaison's notes | Drop-off and time-to-first-payment |
| Operator interventions: each time someone other than the participant changes anything, with type (env var, secret, database row, contract call, explanation only) | Liaison log | Exit test for C1. Any env var, secret or config edit fails the exit. |
| First confusion: the first moment the participant hesitates, and what they said | Liaison, in the participant's words | UI and text fixes. `docs/phase03-release-runbook.md` already asks for this on the reviewer walkthrough. |
| Short questionnaire after each milestone (**Recommendation:** five questions: could you tell what you were approving, did you understand each denial, did you know how to freeze, did you trust the verifier page, what would you change) | Form with pseudonymous ID | Usability score and quotes |
| Incident and near-miss reports from participants | A named contact channel (**Not in the repo**) | Feeds `incident-runbook.md` |
| Keyboard-only and narrow-screen review of the address and amount screens | One participant, as in `docs/phase03-release-runbook.md` item 5 | Accessibility findings |

Triage every item within two working days (**Recommendation**) into: blocks exit, fix before more participants join, backlog. Keep a single findings list with an owner for each item.

## 6. Independent review

The review checks the tenant boundaries and the on-chain deployment claims. It is separate from the Phase 3 diff review of 2026-12-16 (`docs/phase3/README.md`), which covered one diff. This review covers the deployed system.

### Reviewer

- Independent of the authors of the Phase 2 and Phase 3 code and of the operator team.
- Receives: the repository at the beta commit, the platform manifest, the threat model, this plan and the claims register, test accounts for two tenants, and a scrubbed export of table structure with row counts.
- Does not receive: production secrets, any Cloudflare token, the admin key, or a D1 token. D1 tokens cover the whole account (D8), and D1 holds private identity evidence and supplier signatures. A reviewer who needs data gets rows from test accounts that the operator exports.
- Deliverable: a written report with a finding list (severity, evidence, repro, fix), the commit reviewed, and a statement of each claim in section 4 that the reviewer confirmed, narrowed or rejected.

### Tenant boundary scope

The reviewer must verify, with a negative test where possible:

| Area | What to verify | Reference |
| --- | --- | --- |
| Vault access | Every owner route resolves the vault from server state plus an on-chain `owner()` check, and the request never names an owner. Vault 403 does not reveal whether a vault exists. | `web/server/vaults/access.mjs`, `docs/phase2/README.md`, T1 |
| Data scope | Every query on tenant tables is scoped by `(chain_id, vault_address)` and owner. Check payment operations, jobs, supplier proofs, settings, sessions, agent lists. | Migrations 0013 to 0019, `docs/phase0/03-tenant-data-model.md`, T1 |
| Signer | Confused deputy: a forged operation row pointing at another vault does not produce a signature. The hosted signer serves only the legacy vault. | T2, `cloudflare-signer.mjs` |
| Relayer | Relays only the stored signed intent. Gas is charged to the stored vault. The nonce lane and cancellation logic are correct under concurrent runs. | T3, T4, T10, `cloudflare-relayer.mjs`, `relayer-cancel.mjs`, `tenant-gas.mjs` |
| Public signature endpoint | `POST /api/agent/payment-signatures` accepts a signature only for a waiting operation, once, before the deadline, from the mandate's signer, and only while that mandate is the only active one. Rate limits hold. | `agent-signature.mjs`, Phase 3 findings F-1, V-1 to V-4 |
| One-active-mandate rule | Enumeration from `AgentRegistered` logs is complete and bounded, and the app refuses preparation with extra mandates. | T11, `mandates.mjs` |
| Verifier | A call to any contract that is not a factory vault returns `invalid`. Decisions show the right vault, owner and agent. No private data. | T12, T13 |
| Identity | The issuer key exists only on the identity Worker. The Worker refuses a wallet with no approved vault. Per-wallet and global lookup budgets hold. | T8, T9, `claim-signer.mjs` |
| Stop switch | Pausing blocks preparation, signature acceptance and relaying. A read error pauses. Cancellation continues. | `platform-control.mjs` |
| Retention | Each rule deletes only what it states, and a rerun is safe. | `guardian-ops` and the retention table |
| Isolation of the arena | The arena shares no keys or state with tenants. | T14, `tests/arena-isolation.test.mjs` |
| Secrets and routes | The private Workers have no public route. Secrets exist only where the key-rotation inventory says. | `key-rotation-runbook.md`, section 1 |

### On-chain deployment claims scope

The reviewer must verify on chain 400 (the RPC needs the header `User-Agent: Mozilla/5.0 GuardianVerifier/1.0`):

| Claim | Check |
| --- | --- |
| The factory is the pinned one and has no admin powers over vaults. | Address, runtime hash and the vault creation-code hash in the manifest equal the chain; the factory source has no owner functions; `forge build --sizes` shows the factory under the 24,576-byte limit. |
| Only the factory's `VaultCreated` events define tenant vaults. | A vault from a look-alike factory is rejected by `verifyTenantVault` (T5, T6). |
| `GuardianVault.owner` equals the caller of `createVault`, and cannot change. | `owner()` for each beta vault equals the participant wallet; the source declares it `immutable`. |
| The registry admin is the dedicated key and is immutable. | `admin()` equals the recorded address; the source declares it `immutable`; the address is not any owner, issuer, relayer or tenant address (D6). |
| The issuer is registered and rotation works. | `issuers(issuerId)` equals the identity Worker's signer address; a rotation on a test registry set behaves as in `key-rotation-runbook.md`, section 5. |
| Passport and identity registries are linked once. | `passportRegistry()` on the identity registry equals the passport registry; the passport registry's `identityRegistry()` equals the identity registry. |
| The vault's owner functions work while frozen where the claims say so. | `recover`, `revoke` and `revokePayee` succeed while frozen. `enroll` and cap changes do not. |
| Deployment costs and sizes in the documents are accurate. | Compare D1's measured values (factory 1,646 bytes of runtime code; vault creation about 4.78M gas) with the live deployment. |

The reviewer states which of these checks they ran themselves and which they took from Guardian's records.

### Review timing

Start after entry criteria E1 to E13 are met, so the reviewer sees the system that participants use. Findings rated high block the exit. **Recommendation:** freeze the beta commit for the review, and re-review any change to the areas above.

## 7. Operations during the beta

- Daily: operator checks the platform stop switch is clear, the relayer balance, `tenant_gas_ledger` totals against the limits, the blocking-operations query (`incident-runbook.md`, section 3), the retention Worker's last run, and the identity lookup counters.
- Weekly: read a sample of Worker logs for secrets or participant data (C13). Review the findings list.
- Every deployment: record a Time Travel bookmark before a migration, and the Worker version IDs after.
- Alerts (**Recommendation**, since none exist in the repo): a non-final operation older than 720 seconds, relayer balance below a threshold, `payments_paused` set, retention not run in 36 hours, identity lookups above 100 in a minute.

## 8. Stop criteria

Stop means: set the platform stop switch if payments are involved, pause onboarding, tell participants, and follow the matching incident procedure. Resume only with a written decision from the beta lead and the second operator.

| Trigger | Action |
| --- | --- |
| Any evidence that one tenant read or changed another tenant's data, or acted on another vault | Stop everything. Treat as a security incident. Preserve evidence. |
| Funds lost beyond the vault's caps, or a payment that the vault's policy should have denied | Stop. Freeze affected vaults through their owners. |
| Private data (invoice text, private evidence, signatures, tokens) in a public record or log | Stop onboarding. Remove the data. Review the logging change. |
| Issuer key or relayer key suspected compromised | Stop. `incident-runbook.md`, sections 4 and 6. |
| Registry admin key lost or compromised | Stop onboarding to that set. `incident-runbook.md`, section 5. |
| A stuck relayer transaction outlasts the 720-second timeout, or happens more than once in a day (plan decision 4: revisit the shared relayer) | Stop new payments. Investigate. Decide whether to move to per-tenant relayers before resuming. |
| A `replaced` operation, or a transaction on the relayer address that no operation explains | Stop payments until reconciled against the canonical chain. |
| Database loss or corruption | Stop. `incident-runbook.md`, section 11. |
| A Cloudflare token or Worker secret leak | Stop. `incident-runbook.md`, section 12, and the full rotation order. |
| The ME ID lookup budget is exhausted, or lookup cost spikes beyond the beta budget | Pause enrollment. `incident-runbook.md`, section 13. |
| The RPC is unavailable for more than 60 minutes (**Recommendation**) | Stop new payments. Wait or change the endpoint. |
| A participant cannot complete onboarding without an operator editing an environment variable or secret | Not a safety stop. The beta continues, but the exit test fails, and the fix is a blocking finding. |
| The independent reviewer reports a high-severity finding | Stop onboarding until it is fixed and re-reviewed. |

## 9. Exit criteria

The beta exits when every row is true. Each maps to the Phase 4 exit.

| ID | Criterion | Exit half | Evidence |
| --- | --- | --- | --- |
| X1 | Every participant completed onboarding steps 1 to 10 with zero operator edits to environment variables, secrets or Wrangler config. | A | Intervention log, config and secret-name diffs (C1) |
| X2 | At least two participants ran the full flow: vault, agent, caps, payee, funding, allowed payment, denial, freeze, revoke, recover. | B | Chain transactions, verifier records (C3, C6, C7) |
| X3 | Every claim in the register has evidence under `evidence/phase4/`, or has been narrowed to what its evidence shows (including the relayer timeout claim, C8). | B | `evidence/phase4/` records |
| X4 | Cross-tenant negative cases passed live for each owner route and Worker in scope. | B | C2 and C4 records |
| X5 | The independent review report is delivered, no high-severity finding is open, and every medium finding has a fix or an accepted risk written down. | B | Review report and findings list |
| X6 | The incident drills in E13 are recorded and every runbook gap they found is fixed. | A | Drill records |
| X7 | No private data was found in public records or logs, and retention ran daily with matching counts. | B | C13, C14 |
| X8 | The accepted risks in section 4 are written in the product text and the documents that state the claims. | B | Product text review |
| X9 | A decision on the shared relayer: keep it, or move to per-tenant relayers, based on the beta's stuck-transaction record and tenant count (plan decision 4). | A | Written decision |
| X10 | Participants have recovered or abandoned their test funds, mandates are revoked, and participant data is retained or deleted per the retention rules. | B | Final balances and retention check |

Record the exit as `evidence/phase4/exit.json` in the existing phase record shape (`evidence/phases/*.json`): `status`, `revision`, `recordedAtUtc`, the checks, and a pointer to each artifact. Production-funds claims need separate documentation of bytecode, assets, costs, rate limits, retention and ownership (plan release acceptance checklist). Passing this beta does not authorize real funds.

## 10. What this plan could not determine from the repo

- Which environment hosts the beta, and the state of the production release (the docs record staging as released and production as not).
- The people in each role, the participant contact channel, and the alerting tool.
- Whether `evidence/phase2/staging-two-owner.json` has been produced. It is named in the rollout and absent from `evidence/`.
- Whether the retention Worker is deployed on the beta environment.
- The ME ID lookup fee and the Time Travel retention for this Cloudflare account.
