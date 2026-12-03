# ME Guardian delivery plan and acceptance ledger

**Product:** [Guardian PRD](prd.md) · **Scope authority:** [brief v3.3](../project-brief.md) · **Planning date:** December 2, 2026\
**First milestone:** prove identity association, enrollment, custody, outbound payment and owner recovery on the chosen ME environment. The team reports registration, access to an associated test wallet, and test funds. No personal identifiers are needed in this document.

## 1. First two days · Gate 1

Assign one accountable teammate to each role before execution. Roles can be combined across a 2–5 person team. Chain engineer owns custody and deployment, identity engineer owns binding and attestation, agent/backend engineer owns signing and receipt reconciliation, product/demo engineer owns the console, verifier and judging package. Keep operator, attester, vendor, agent and owner credentials separate regardless of staffing.

Use the minimum contracts, harness and read-only CLI/status page needed for these checks. Exercise identity and EVM funding in parallel once the target environments are recorded. The project’s gate has eight checks. These are team-defined engineering criteria, distinct from Harbor’s submission rules.

### Record the test environments

- **Identity owner.** Pin the `meta-earth-js-sdk` version and source revision, ME network, identity endpoint and explicit layer. Set up a disposable wallet with a real ME ID association and a challenge-signing flow. The SDK defaults identity calls to `hub`. [SDK identity service](https://github.com/openmetaearth/meta-earth-js-sdk/blob/master/src/modules/identity/service.ts)
- **Chain owner.** Record the expected EVM chain ID, JSON-RPC URL and confirmation rule before signing. Keep the gas funding route and denomination separate from the spend asset and its funding provenance. Record the asset address or native identifier, decimals, and selected compiler/EVM target. The SDK documents an HTTP EVM default with chain ID `400`. The Hub guide lists different Cosmos endpoints, and the faucet lists Hub and DA choices. Verify the actual EVM route and funded balance. [SDK EVM operations](https://github.com/openmetaearth/meta-earth-js-sdk#evm-contract-operations-sdkcontract) · [ME Hub guide](https://github.com/openmetaearth/me-docs/blob/main/docs/development-guides/for-developers.md) · [ME faucet](https://www.mec.me/en-US/faucet)
- **Product owner.** Record the HTTPS verifier URL and the HTTPS JSON-RPC route or server-side read endpoint it uses. Check access from a separate browser/device without a wallet. Capture the exact chain and deployed addresses the verifier reads.

### Run the eight checks

The first implementation task is the minimal harness at `web/scripts/gate1.mjs`. The commands below specify its planned interface. Follow the order within each dependency chain. The harness must write the listed evidence under `evidence/gate1/`, update `status.json`, and return exit code `0` only when the check meets its passing criteria. A failure returns a nonzero code and records its cause and any partial evidence. Capture any required manual observation before recording a pass. All checks start at **NOT RUN**.

| ID and invocation | Accountable role and prerequisites | Passing observation | Evidence filename | If it fails |
|---|---|---|---|---|
| ID-01 · `node web/scripts/gate1.mjs ID-01` | Identity · disposable wallet and challenge-signing flow | Recover exact signer from a valid challenge. Wrong signer, wrong domain, expired challenge and replay fail. | `wallet-challenge.redacted.json` | Fix challenge/session handling before relying on identity. |
| ID-02 · `node web/scripts/gate1.mjs ID-02` | Identity · ID-01 and pinned SDK/endpoint | Live positive result proves the signer is the exact registered primary account or bound sub-account. Check missing, incomplete, mismatch and unavailable outcomes independently. Label fixture-based negative cases. | `me-id-lookup.redacted.json` | Stop enrollment and Phase 02 until the exact association is proven. |
| ID-03 · `node web/scripts/gate1.mjs ID-03` | Identity · ID-02, ASSET-01, test issuer and minimal registries | On ME EVM, an eligible claim authorizes enrollment. Invalid signer, replay, expiry and revoked claim fail against the deployed enrollment path. Record the live success receipt and label each negative probe's environment and invocation. | `attestation.json` | Fix issuance or registry verification. Keep the identity gate unpassed. |
| ID-04 · `node web/scripts/gate1.mjs ID-04` | Product · ID-03 and reachable HTTPS read route | Read the deployed claim/passport and show the exact assurance wording, timestamp and state from a wallet-free browser. | `verifier-snapshot.json` | Repair deployed reads or review access and rerun the check. |
| ASSET-01 · `node web/scripts/gate1.mjs ASSET-01` | Chain · expected EVM chain, RPC, gas and pinned build inputs | Live chain ID matches, latest block advances, deployment succeeds and runtime code matches expected deployed bytes. | `rpc-chain.json`, `deployment.json` | Stop on mismatch. Verify the endpoint, gas or compiler target before retrying. |
| ASSET-02 · `node web/scripts/gate1.mjs ASSET-02` | Chain · ASSET-01 and funded test asset | Deposit the selected asset. Prove provenance and exact vault balance delta and reconcile the depositor's gas separately. | `deposit.json` | Verify funding and denomination. Requalify custody if the asset changes. |
| ASSET-03 · `node web/scripts/gate1.mjs ASSET-03` | Chain · ASSET-02, authorized test signer and synthetic recipient. Requires the ID-03 mandate. | Vault-controlled payout has a successful canonical receipt with exact recipient and vault balance deltas. | `payout.json` | Troubleshoot the outgoing transfer. Keep vault custody claims on hold until a real payout is evidenced. |
| ASSET-04 · `node web/scripts/gate1.mjs ASSET-04` | Chain · ASSET-03, active test signer and sufficient vault balance | Freeze, then submit an otherwise valid fresh signed agent request against the freeze version. Confirm a frozen denial and unchanged balance. Show unauthorized recovery failing and owner recovery moving the remaining funds. | `recovery.json` | Treat failure of agent freeze or owner recovery as a release blocker. |

Maintain `status.json` with status, run time, source commit, test invocation, named owner, operator, environment and evidence reference per check. Chain runs include the endpoint without credentials, chain ID, block/hash, contract, transaction hash, receipt status, artifact/source/runtime hashes and relevant balances. Keep privacy-scrubbed off-chain transcripts and protect reusable, unexpired signatures. Label live, local and fixture results.

**December 3 decision.** Require all eight passes for the selected deployment and asset. Unresolved binding stops enrollment and the build under this brief. An alternative asset requires fresh custody, payout and recovery evidence. Record any failed checks, named owner and retest decision. A different enrollment design requires separate approval before implementation.

## 2. Delivery sequence

| Window | Deliverable and owner | Depends on | Acceptance at handoff |
|---|---|---|---|
| Dec 1–2 | Gate 1 harness and evidence · identity, chain, verifier | Team wallet/funds and confirmed target environment | Eight recorded decisions as above. Independently inspect evidence and document unresolved dependencies. |
| Dec 3–7 | Registries, embedded payees, vault and accounting · chain + identity + agent/backend | Eight Gate 1 passes | Deploy identity registry, passport registry, then vault with a policy-check library. Bind owner, agent, vault and selected asset. Run local authorization/invariant tests, register a payee, produce live approved/denied/revoked examples. Confirm normal issuer rotation, emergency quarantine and owner recovery. In parallel, run Task 04.1 with both invoices and record the real model outputs. |
| Dec 8–12 | Invoice workflow, owner console, read-only verifier · agent/backend + product | Confirmed contract ABI, events, addresses and identity observations | Connect → enroll → set policy → fund → approve payee → pay → inspect → revoke/recover. One genuine model run, one actual redirection denial, one legitimate transfer. Run the Phase 03 operator and independent reviewer exercises and retest corrections. Opening the verifier from another device requires no wallet or private data. |
| Dec 13–16 | Optional arena and adapter · agent/backend | P0 confirmed and a finite test budget assigned | Open public writes only after arena tests pass. A second integration can exercise the same restricted signing and vault path. If limits or uptime fail, ship confirmed read-only demonstrations. |
| Dec 17–18 | Stabilization and user validation · all roles | Working P0 | Clean-checkout run, Foundry unit/fuzz/invariant results, static analysis, live smoke receipts, bytecode/ABI checks, operator and independent verifier exercises. Freeze feature scope. |
| Dec 19–20 | Submission package · captain + product | Verified claims and artifacts | A teammate outside each implementation checks receipts, redactions, runbook and viewer access. Record the English demo and final commit. |
| Dec 21 | Submission buffer · captain | Complete handoff | Submit before 15:59 UTC / 21:29 IST using the announced community portal. Preserve confirmation and edit link privately. |
| Dec 24 / Jan 15 | Review / Demo Day · product + operations | Submitted revision | Keep verifier and archived receipts accessible during review. Aim for Demo Day availability. Public writes stay subject to the tested budget. |

**Fallback order from the brief:** disable public arena writes first, then remove optional co-approval and adapter integration, then simplify UI polish. Keep confirmed records and the P0 real-model demonstration. Record each deferral in the results ledger. The team’s access to a test wallet does not establish all members’ advanced certification; the captain should check the registered roster privately.

## 3. Interfaces a builder must preserve

| Component | Inputs and authority | Output used by others |
|---|---|---|
| Guardian attester and identity registry | Wallet challenge, official association response, authorized claim type and issuer/epoch; separate administrator for rotation/quarantine | Scoped historical claim, checked time, expiry, revocation and epoch state. Only a current eligible claim permits enrollment. |
| Agent passport registry | Owner authorizes an independent signer, vault, policy version and mandate expiry | Queryable owner/agent/vault link, enrollment epoch and present restrictions. Vault enforces the current link at execution. |
| GuardianVault and policy checks | Embedded payee records; owner administration and recovery; signed payment requests from any relayer | Versioned payee approvals/revocations, freeze, denial/hold/execution and recovery events plus state. Deploy with one asset and one canonical payment entry point. |
| Owner console and signer | Vendor proof and owner confirmation; real model proposal passed to a separate restricted signer | Owner-approved destination, typed agent request and human-readable confirmation. The signer may reject malformed proposals; it must preserve a well-formed proposed recipient so the contract can decide. |
| Public verifier | Chain ID, vault, ABI and request/transaction reference, reconciled canonical state, retained proof when available | Decision at the recorded block, current mandate, identity freshness and receipt. Mark missing proof, stale reads and outages explicitly. |
| Optional adapter | Guardian operations defined in brief §13, signer outside model | Same signatures, restrictions and results for a second agent. Optional public arena adds isolated deployment, session and budget controls. |

Build against the [identity lifecycle](../project-brief.md#7-guardian-attester-enrollment-time-identity-with-honest-freshness), [signed intent rules](../project-brief.md#9-payment-intent-signatures-and-replay-protection) and [payment outcomes](../project-brief.md#payment-outcomes). Publish the deployed ABI, contract source and reason-code mapping. Join the signed request, decision log and context snapshot by chain, vault, transaction and request hash. Check the emitting address, event signature, canonical block hash and transaction/log positions. Use the decision-time snapshot for historical payee data, including changes later in the same block.

## 4. Test ownership and scope

For each ID below, create a result at `evidence/acceptance/<ID>.json` and copy its individual expected outcome from [brief §15](../project-brief.md#15-security-acceptance-matrix-replaces-all-earlier-conflicting-lists). The Gate 1 IDs use the passing criteria and evidence locations in §1. Each result includes the release tier, accountable owner, environment, invocation, expected and observed outcome, source commit, and evidence links. Use **NOT RUN** before execution, **PASS** or **FAIL** after execution, and **DEFERRED** for cases excluded by a recorded scope decision. A deferral never counts as a Gate 1 pass.

| Tier · PRD | Accountable role | Case IDs | Required execution environment |
|---|---|---|---|
| Gate 1 · R1, R3–R6 | See §1 | ID-01, ID-02, ID-03, ID-04, ASSET-01, ASSET-02, ASSET-03, ASSET-04 | Per §1, including live ME, wallet-free HTTPS and labeled negative fixtures where specified |
| P0 · R1, R6 | Identity | ID-05, ID-06, ID-07, ID-08, ID-11 | Foundry registry/mandate tests and verifier integration. Include live ME rotation and quarantine checks. |
| P0 · R1, R6 | Identity | ID-09, ID-10, ID-12 | Identity integration with outage, absent-association and incomplete-response fixtures |
| P0 · R3–R5 | Chain | V-01, V-02, V-03, V-04, V-05, V-06, V-07, V-08, V-09, V-10 | Foundry unit, fuzz and invariant tests. Record live ME payment, denial and recovery in Gate 1 and the demo. |
| P0 · R3–R5 | Chain | V-11, V-12, V-13, V-14, V-15, V-16, V-17, V-18, V-20 | Foundry plus live ME receipts for the submitted allowed, denied and reverted outcomes. Use a test asset for qualification and failure cases. |
| P0 · R4, R5 | Chain | V-21, V-22, V-23, V-24 | Foundry and a relayer integration run that checks nonce state and canonical receipt deduplication |
| P0 · R6 | Product | V-25, V-27 | Local EVM and verifier integration with same-block payee changes and unrelated asset movement |
| P0 · R2, R6 | Product | PAY-01, PAY-02, PAY-03, PAY-09, PAY-10, PAY-11, PAY-12 | Console and verifier integration with synthetic vendor proof and actual approval transaction decoding |
| P0 · R2, R4 | Chain | PAY-04, PAY-05, PAY-06, PAY-07, PAY-08, PAY-13, PAY-14 | Foundry contract tests including the two-approved-supplier case and live ME redirection denial in the reference demo |
| P0 · R4 | Agent/backend | JOB-01 | Local HTTP, worker, signer, relayer and EVM integration with concurrent retries, lost response and restart |
| P0 · R7 | Agent/backend | DEMO-01 | Real model, live ME vault and retained session and receipts |
| P1 · R7 | Agent/backend | ARENA-01, ARENA-02, ARENA-03, ARENA-04 | Real model and disposable ME deployment, with visible outcomes and receipt evidence |
| P1 · R7 | Agent/backend | ARENA-05, ARENA-06, ARENA-07, ARENA-08, ARENA-09 | Arena pre-release integration with controlled quota, outage and invalid-input cases |
| P1 · R7 | Arena operator | ARENA-10, ARENA-11, ARENA-12, ARENA-13 | Disposable ME deployment for stop/recovery and runtime validation, plus canonical receipt reconciliation and fallback checks |
| P2 · R4 | Chain | V-19, V-26 | Foundry hold finalization tests and live ME acceptance before shipping the feature |

Fuzz successful outflows against active mandates, exact payee/version, nonce, caps and pause state. Include rollback, role separation, loss of authority after revocation, and monetary and expiry boundaries. Record the Foundry and compiler versions, exact command, EVM target, fuzz seed, and invariant runs, depth and revert settings. Keep the configuration and failing sequence with the result when available. [Foundry invariant testing](https://www.getfoundry.sh/guides/invariant-testing/)

## 5. Decisions and risk owners

| Decision or risk | Accountable role | Resolution before release |
|---|---|---|
| Identity network, EVM RPC, address mapping, browser reachability and gas availability | Identity + chain | Pin tested SDK revision, method, observed environments and wallet flow. Verify live reads from hosted HTTPS. Record the ID-02 result for the exact owner and stop this design if unresolved. |
| Asset source, decimals, canonical MEC claim and compiler/EVM compatibility | Chain | Confirm deployment, deposit, outgoing payment, recovery and bytecode. Record gas and transfer asset separately. Label demo tokens explicitly. |
| Agent bypass, owner compromise or vendor-key compromise | Chain + product | Restrict agent runtime to a vault-limited key with no independently spendable funds. Require exact owner confirmation. State assumptions and the limits of the claim to the user. |
| Central attester, expired proof or compromised issuance | Identity | Enforce scoped issuance, routine rotation and explicit quarantine. Keep recovery independent. Show timestamp and live mandate separately. |
| Replay, failed writes and inconsistent counters | Chain + backend | Apply the canonical nonce and rollback rules. Document the tested confirmation rule. Count only reconciled canonical denials by chain, vault and signed request hash. |
| Freeze administration and payee replacement | Chain + product | Allow revocation and recovery during freeze. Require unfreeze for payee approval, policy edits and mandate enrollment. Advance payee and policy versions according to the brief. |
| Public cost, allowed-payment depletion and signer exposure | Arena operator | Set finite total and per-session limits from actual funds and model quota. Record units, reset policy and operator. Prove concurrency, exhaustion and stop behavior before enabling public submissions. |
| Provider/model/chain outage during judging | Product + backend | Separate refusal, unavailability, pending, revert, denial and allowed outcomes. Offer timestamped real receipts and labeled replay. Keep public verifier readable and usage claims accurate. |
| Privacy and receipt reproducibility | Identity + independent reviewer | Check sanitized transcript and manifest for identifiers/secrets. Recheck each flow with an independent RPC/explorer or raw receipt. Record the evidence source behind an off-chain observation. |

Open implementation inputs: assign actual role owners, establish endpoint/asset/confirmation settings, choose compatible wallet signing and supported LLM, and measure arena operating limits. Record these when demonstrated. ME Pass integration, custom Rollapp and a continuously refreshed identity claim are outside the required path.

## 6. Judge handoff

| Video time | Show |
|---|---|
| 0:00–0:30 | Show the two Zoho demo PDFs side by side. Highlight the same supplier and settlement amount, then the one changed payout address. |
| 0:30–1:10 | Actual scoped association observation and owner-approved agent mandate. |
| 1:10–1:50 | Vendor proof and explicit owner approval of the entire payout address. |
| 1:50–2:20 | Legitimate payment, receipt and recipient balance increase. |
| 2:20–3:20 | Trace the changed address from the PDF through the extracted text and real model proposal to the vault’s denial receipt and movement evidence. Use a labeled recorded real session if needed. |
| 3:20–3:55 | Revoke the agent and show the result of its next request. |
| 3:55–4:30 | Open the independent verifier, contrast enrollment time with current authority, and point to evidence and limitations. |

Map submission material to the official rubric: **30 technical implementation** (reproducible build, tests and receipts), **25 ME application** (actual account lookup, vault deployment and decisions), **20 product value** (supplier workflow and observed user feedback), **15 innovation** (link an agent mandate, vendor-controlled key, owner-approved destination and inspectable outcome), **10 UX** (clear confirmation and wallet-free read path). A report of user feedback must identify the exercise and observed results. Awards are ranked across all tracks. [HARBOR rules](https://www.mec.me/en-US/hackathon/harbor)

- [ ] Identify the target user, problem and core features. Name at least one core feature running on ME Network and link its reproduction instructions, canonical run record and final commit. Recheck eligibility if Gate 1 changes scope.
- [ ] Use the registered team name and captain’s ME ID. Privately verify the roster has 2–5 members and every member has ME ID advanced certification.
- [ ] Supply repository, exact final commit, reproducible setup, English materials, deployed contract source/ABI, chain and asset details, artifact hashes and sanitized records. Grant judges access to private resources.
- [ ] Supply the 3–5 minute video, online experience or local instructions, run records, README test matrix with actual results, scope limitations and independent sign-off. Identify work completed during the event.
- [ ] Recheck judge links without developer credentials and publish verified claims. Preserve access to the submitted version through December 24 review. Use the detailed schedule for January 15, 2027 Demo Day. [Official HARBOR schedule and requirements](https://www.mec.me/en-US/hackathon/harbor)

## 7. Traceability to all 22 brief sections

| Brief § | Requirement carried forward | PRD or plan location |
|---|---|---|
| 1 | User, outcome, threat, non-goals | Product outcome and release scope |
| 2 | Design revisions | R1, R2, R4, R7 and release scope |
| 3 | Event and eight engineering checks | Gate 1 and judge handoff |
| 4 | Documented ME capabilities and live unknowns | ME documentation table and risk owners |
| 5 | Trust boundaries and custody invariant | Product outcome, R1–R7 and invariant tests |
| 6 | Actors, modules and deployment sequence | Delivery sequence and interface table |
| 7 | Enrollment, attester rotation, compromise and privacy | R1 and R6 |
| 8 | Vendor proof, embedded payee record, authority and edge cases | R2 and payee tests |
| 9 | Typed intent, signer separation and replay protection | R4 |
| 10 | Exact vault policy and fixed UTC-day accounting | R3–R5 |
| 11 | Payment states, atomic events, held requests | R4 and interface table |
| 12 | Separate arena, public metrics, budget and downtime | R7 and arena risks/tests |
| 13 | Owner console, verifier and developer adapter | R1–R6, R8 |
| 14 | Gate, P0, P1, P2, later and fallback order | Release scope and delivery sequence |
| 15 | Named acceptance matrix and fuzz properties | Test ownership and linked normative cases |
| 16 | 4:30 English demo and availability | Judge handoff |
| 17 | Dates, role split and fallback decisions | Gate 1 and delivery sequence |
| 18 | Pitch, differentiators and unsupported claims | Product outcome, R6–R7 and judging rubric |
| 19 | Security, asset, attester and operating risks | Decisions and risk owners |
| 20 | Gate evidence, submission artifacts and independent sign-off | Gate 1 and judge handoff |
| 21 | Documentation and unresolved runtime questions | ME documentation table and open implementation inputs |
| 22 | Change control and readiness | PRD change control, acceptance ledger and handoff checklist |
