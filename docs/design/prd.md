> **Note.** This is the original product requirements document for HARBOR 2026, written on 2026-12-02. It describes intent, not the shipped product. Differences: the shipped vault is native test MEC only (no ERC-20), owner review holds (P2) and the public arena (P1) were built (the arena is closed), and the app became a multi-owner platform with a vault factory, a versioned agent API and an MCP package. For the current state see [`../architecture.md`](../architecture.md) and the [README](../../README.md). The delivery plan this file once linked to was removed.

# ME Guardian product requirements

**HARBOR 2026 · AI and Trust Infrastructure · December 2, 2026**\
Product baseline: [project brief v3.3](project-brief.md).

**Starting position.** The team reports that it is registered and has access to an ME ID–associated test wallet and test funds. The workspace contains the design brief. All eight integration checks await evidence. Access to funds gives the team a starting point. It does not establish the asset representation, address binding, or the vault’s ability to pay.

## Product outcome

A small business authorizes an agent to pay a known supplier up to a limit. The supplier proves control of its payout key and the buyer approves that exact destination. When an invoice proposes a different destination, the agent may accept the instruction. The vault must still enforce the buyer’s decision. A merchant or judge can independently inspect what was authorized, what the agent proposed, and whether any funds moved.

**Success on testnet:** one owner, one independent agent, two synthetic vendors, one supported asset, a funded vault, a successful payment, a changed-address denial, and a subsequent refused payment after revocation. A reviewer can reconcile each result against the chain from the submitted commit. The identity check must influence enrollment. The contract must control the assets. The same execution rules apply regardless of the model, frontend, or relayer.

**Boundary of the promise.** Guardian protects funds held exclusively in its vault under the current owner-authorized policy. The agent may choose any approved supplier within budget. If an invoice is intended for A and the agent submits approved supplier B’s matching ID and address, B can receive the funds. An approved vendor can also receive a mistaken amount within budget. A request nonce prevents reuse of the same signed request; it does not establish that a business invoice was paid only once. The design trusts the owner’s initial supplier approval and signing key, Guardian’s identity attester for its observations, the deployed contracts, and the chosen chain. Wallet association and payout-key control each have a narrower meaning than legal identity. Model output, external documents, memory, browser displays, indexers, and relayers cannot authorize a payment.

## Release scope

| Level | Included | Release condition |
|---|---|---|
| Gate 1 | Minimal identity and custody harness, small contracts, read-only verifier | All eight checks pass. An unresolved owner-to-ME binding blocks enrollment and the full build. |
| P0 | Attestation and agent mandate, vault and embedded payees, signed requests, spend limits, freeze and recovery, real-model invoice reference demo, owner console and verifier | A reviewer can reproduce authorization, a permitted transfer, an authenticated denial, and revocation using actual ME records. |
| P1 | Public **Break the Vault** arena with isolated disposable test funds; small developer adapter and optional second-agent example | Core is stable. Public writes require verified operational limits, a stop control, and receipt reconciliation. |
| P2 | A one-time owner approval for a payment held for review | Final execution passes every current hard check. Ship only after P0 is stable. |
| Later or outside scope | Automatic payee rotation, cooldowns, business KYC, threat registry, custom Rollapp, bridge, cross-chain transfers, marketplace, staking and reputation | No dependency on these for submission. Also exclude customer funds, personal-data storage, general prompt-injection prevention, universal OAuth security, and telephony. |

## What ME provides and what Guardian must prove

Sources checked December 1, 2026. Gate 1 records the live environment and pins the SDK revision used for evidence.

| Subject | Documented capability | Decision and runtime proof |
|---|---|---|
| Network layers | Meta Earth describes Hub settlement, RollApp execution, and data availability. Its developer center lists EVM and WASM tooling. | Target an existing ME testnet EVM environment. Record its actual chain ID and endpoint separately from the network/layer used for identity and faucet funding. A Hub transfer alone cannot validate EVM custody. [Network architecture](https://www.mec.me/en-US/blog/me-network-2-0-officially-launched-marking-a-major-upgrade-t) · [Developer center](https://www.mec.me/en-US/developer-center) |
| Owner account association | The SDK exposes main-account, DID, and ETH-derived sub-account lookups. Identity methods default to `hub`. | Validate the recovered signer against the association returned for its ETH-derived sub-account using the exact acceptance rule in R1. Record method, layer, time and redacted outcome. [SDK identity methods](https://github.com/openmetaearth/meta-earth-js-sdk#getmeidbysubaccountsubaccount-layer) · [SDK identity service](https://github.com/openmetaearth/meta-earth-js-sdk/blob/master/src/modules/identity/service.ts) |
| Wallet and EVM | SDK contract operations support deployment, writes, reads and bytecode inspection. The documented testnet default uses HTTP and chain ID 400. SDK-managed writes use a locally held ETH-derived signing account. | Discover and compare live chain ID with the intended environment before signing. Record compiler target, deployment receipt and runtime code. Test the wallet’s typed-signing flow with a disposable account without requesting a user seed. Verify a working HTTPS read path from the hosted verifier. A preflight call is a preview only. [SDK contract operations](https://github.com/openmetaearth/meta-earth-js-sdk#evm-contract-operations-sdkcontract) |
| Funding and denomination | The faucet lists Hub and DA choices and documents a daily test-token limit. The SDK also includes a deployable token example. | Record the source layer, gas denomination, actual EVM balance and spend asset independently. Prefer a proven native route, otherwise use one proven fixed-address ERC-20. Record symbol, address or native identifier, decimals, provenance and exact balance changes. Label an arbitrary token **Guardian demo test token — not MEC**. [ME faucet](https://www.mec.me/en-US/faucet) · [SDK examples](https://github.com/openmetaearth/meta-earth-js-sdk#react-demo-app) |
| Attestation and signatures | The documented ME lookup can supply Guardian’s off-chain observation. EIP-712 defines typed signing. OpenZeppelin’s SafeERC20 accounts for tokens with differing return conventions. | Use a Guardian-scoped attester. Treat chain-native identity reads, advanced KYC claims, third-party ME Pass login and canonical EVM MEC as unproven. Validate signature support and replay protection independently. For ERC-20, pin tooling and compare balances even after a successful call. Exclude rebasing and fee-on-transfer assets. [EIP-712](https://eips.ethereum.org/EIPS/eip-712) · [SafeERC20](https://docs.openzeppelin.com/contracts/5.x/api/token/erc20#SafeERC20) |

## User journeys and acceptance criteria

### R1 · Owner proves association and enrolls an agent · P0

The owner connects a wallet, signs a fresh domain-, nonce- and expiry-bound challenge, and sees which account was checked. Reject a wrong signer, expired challenge or reuse. Encode the recovered EVM signer as the ETH-derived `me1` lookup key and query `getMeIdBySubAccount` on the pinned SDK and explicit identity layer. Require a positive result, the associated main account, and a bound sub-account matching the lookup key. An incomplete positive response requires a verified reciprocal lookup under the canonical rule. Distinguish a missing record, unresolved incomplete response, account mismatch and provider outage. Each prevents issuance. During an outage, show the last evidenced observation with its original timestamp. [Canonical identity path](project-brief.md#4-me-network-feasibility-documented-vs-not-validated) · [SDK response normalization](https://github.com/openmetaearth/meta-earth-js-sdk/blob/master/src/api/identity.ts)

Guardian’s scoped attester issues an enrollment claim binding the owner, claim type `ME_ID_PRESENT`, checked/issued/expiry times, one-use nonce, evidence digest, issuer/epoch, chain ID and registry. Use the brief’s proposed **one-hour maximum** for the enrollment claim. The identity registry checks issuer authority, scope, freshness, revocation and replay. Only the owner can use a current claim to enroll a specific agent signer under a vault, owner, policy version and mandate expiry in the passport registry. Re-enrollment requires fresh proof and owner authorization.

When the claim expires or is individually revoked, show its historical status. Existing mandates continue under their current policy. Routine issuer rotation preserves existing mandates and requires the current epoch for new enrollments, even if a retired epoch's unused claim has time left. Epoch quarantine suspends affected payments until fresh owner-approved enrollment. The owner retains recovery in every case. [Attester lifecycle](project-brief.md#72-attester-authorization-and-key-rotation)

### R2 · Vendor and buyer agree on a payout destination · P0

The owner selects a buyer-local supplier identifier independently of the invoice. The vendor signs a fresh registration binding its key, supplier identifier, payout address, vault, chain, nonce, deadline and proof version. If signing and payout keys differ, require separate proof of payout-key control. The console checks the proofs, rejects reuse or incorrect domain, retains the signed statement off-chain and shows the **full payout address** before owner confirmation.

Owner approval writes the exact address and proof digest to the embedded vault payee record and advances its version. Show active state, version and transaction. Only the owner can revoke or replace it. Replacement uses revocation, fresh proof and explicit approval. Old versions, pending payments and stale signatures cannot authorize the replacement. If the underlying signature is unavailable, display only the owner approval and digest. A digest alone does not verify the vendor’s signature. No separate directory or autonomous address updates.

Immediately before requesting the owner signature, decode the actual approval transaction. Compare its chain, target vault, payee ID, payout address and proof digest to the verified registration and confirmation screen. A mismatch stops the signing flow and requires fresh review. A direct owner transaction can still authorize a destination without this console check. The verifier must distinguish that owner approval from available vendor evidence.

### R3 · Owner funds the vault and sets a budget · P0

The owner sees network, vault, asset, decimals and balance before funding. Show an empty state before the first deposit, pending state after broadcast, and funded state after confirmation. Qualify the selected ERC-20 with exact vault and recipient balance changes for deposit, payout and recovery. The vault enforces the fixed asset and uses checked transfers at runtime. Reconcile gas separately from payment value.

The owner sets per-payment and aggregate UTC-day caps, approved payees, mandate expiry and policy version. Show **UTC calendar-day limit (resets 00:00 UTC)** and successful spend so far. The vault aggregates successful agent outflow per asset per UTC day across agents in that vault. Concurrent payments cannot exceed the cap. Rotation, cap edits, and freeze/unfreeze preserve prior spend. Pending or denied requests consume no budget. Owner recovery has a separate accounting path.

### R4 · Agent requests a payment and the vault decides · P0

The model reads a synthetic invoice or session memory and proposes only supplier ID, destination, amount and purpose. A restricted signer validates the schema, preserves the proposed destination, and signs a scoped intent. The gas-funded relayer submits it. Neither the model nor the relayer holds owner credentials. The contract resolves the payout destination from its own active payee record and compares the proposal before transfer.

The owner console creates a stable operation ID for each deliberate payment submission. A lost response, page reload or concurrent retry with the same operation and payload returns the same job. Reusing its ID with changed input returns a conflict. A deliberately requested second payment uses a new ID.

The signed intent binds agent ID/signer, asset, payee ID/version, proposed recipient, amount in base units, nonce, deadline, policy version and descriptive purpose hash. Bind chain, vault, protocol name and version in the signing domain. At execution, apply the canonical authentication, nonce, policy and balance checks in order. Execute atomically to the stored address. [Payment outcomes](project-brief.md#payment-outcomes)

Allocate a fresh, never-reused mandate ID on replacement or re-enrollment, including for the same signer. Revoke a replaced mandate in the same operation. Check nonce reuse before emitting a decision. Execution, authenticated denial, and P2 hold creation consume the nonce for that vault and mandate. A held request can complete once through its own record. A reverted transfer restores the pre-attempt state.

Advance the vault policy version on material edits and every freeze-state transition. Restoring former settings also advances it. Version each payee independently on revocation and approval. Revoked mandates remain permanently invalid. After unfreeze, require a request signed against the new policy version.

| Observed outcome | What the user sees and what persists |
|---|---|
| Model declines or input cannot form an intent | Explain why no request was submitted. No chain denial is counted. |
| Policy denies an authentic request, including unsupported asset, stale policy or insufficient vault balance | Show confirmed `PaymentDenied` with its reason, zero transfer and unchanged spend. The nonce is consumed. Any later payment requires a fresh signed intent. |
| Authorized transfer | Exactly one transfer to the current stored address, exact recipient delta, updated spend/nonce and confirmed `PaymentExecuted`. |
| Malformed call, invalid signature or wrong binding | Show reverted submission with no decision event. No nonce change. |
| Duplicate nonce | Show reverted duplicate with no new decision. Link the prior outcome when available. |
| Transfer fails after checks | Show reverted execution. Roll back provisional spend, hold and nonce changes. The same authorization can be retried while valid. |
| Pending, replaced or dropped transaction | Show the distinct submission status, request reference, and transaction hash when available. Follow replacements to their canonical receipt. Wait for the configured confirmation rule. |
| P2 owner review | A request that passes every hard check and exceeds the review threshold may become `HELD`. Consume its nonce and reserve no spend. Finalization rechecks all hard conditions and can succeed once. |

For a hold, bind approval to request ID, vault, chain, agent, asset, amount, payee/version, proposed address, nonce, policy version and deadline. The owner can decline or let it expire. No approval overrides a cap, an expired mandate, freeze, changed policy, revoked payee or quarantine. Enforce single execution across retries.

### R5 · Owner stops an agent and recovers the balance · P0

The owner can revoke the mandate or freeze agent payments. Owner-only recovery remains available during freeze, quarantine and identity-service outage. Confirm the destination, amount, resulting balance and recovery receipt. During freeze, allow revocation and recovery. Require unfreeze for new payee approval, policy edits and mandate enrollment. Preserve prior spend and show freeze, revocation and recovery as distinct actions.

### R6 · Merchant or judge independently verifies the outcome · P0

A read-only link opens without wallet connection. Show **ME ID association checked by Guardian (trusted attester)** for an evidenced observation. Supply four separate fields: association checked at, enrollment attestation (issuer, epoch, validity), current agent authorization (active, expired, revoked, frozen or quarantined), and assurance level. Show scope, expiry, effective limits and payee/version as appropriate. For absent or unavailable evidence show the relevant state without a positive badge.

For a payment, join the signed proposal, decision and `PaymentDecisionContext` by chain, vault, transaction and request hash. Show the decision-time payee address, version, active flag, policy version, outcome and asset movement. Include canonical block hash, transaction and log position, confirmation state, and a receipt link or raw receipt. Show current authorization independently. A payee change later in the same block must leave the historical evidence unchanged. Mark unavailable, orphaned and archived evidence explicitly. Minimize public addresses and keep raw ME IDs/DIDs, KYC material, private keys, stable sensitive identifiers and personal invoices out of public evidence and chain commitments. Label the source of movement evidence as token receipt log, native transaction trace, isolated controlled measurement, or unverified. Display net block changes with their block range. [Decision evidence](project-brief.md#proposed-events)

### R7 · Reviewer sees the same enforcement path under altered input · P0 demo / P1 public arena

The required reference demonstration uses a real model, a benign invoice and an altered synthetic invoice, a scoped signer, and the same `GuardianVault.requestPayment` path. Show at least one genuine confirmed denial and one allowed transfer. Distinguish recorded real sessions, current live sessions and deterministic replay. A particular model run can refuse. Archive a real example for judging if a later run differs.

Use Zoho Invoice to prepare both demo PDFs with fictional business details. Show each invoice beside the address the model proposed and the vault’s confirmed decision. The reviewer can open the exported PDF and its exact model input without a Zoho account.

The optional public arena uses a separate disposable test vault of the same verified implementation and function selector, synthetic team-controlled recipients, a dedicated bounded agent signer and a separate gas relayer. Verify both runtime hashes against their deployment inputs. Each visitor receives isolated context/memory and can submit bounded plain text only. The model has no shell, general network tools, key store or owner APIs. Validate/display visitor text safely. Route all public actions to the disposable deployment.

Release public writes only with enforced server-side input, session/IP/account, request, concurrency, model token/cost, gas and total asset-spend limits, anti-abuse gating where appropriate, a finite balance and manual-only replenishment. The operator can stop ingress/signing/relaying and freeze the vault. In-flight transactions can still settle under chain ordering; reconcile them before reporting final totals. On exhaustion stop accepting writes and offer read-only historical receipts or explicitly labeled simulation.

Measure unique accepted sessions, policy-violating proposals, model refusals, simulation outcomes, failed transactions, allowed transfers and confirmed on-chain denials separately. Count a denial only from a canonical successful receipt and authentic vault log. Deduplicate transaction/log identity and link retries to the request. Reconcile replacements and reorganizations before final totals. Model refusals, previews, timeouts and dropped transactions produce no denial count.

Count at most one confirmed denial per distinct signed request in its chain and vault, even if multiple relayers tried to submit it. Rebuild the count from canonical events when a previously counted receipt leaves the canonical chain.

### R8 · Developer integrates a second agent · P1

Expose the brief’s proposed Guardian adapter for association, enrollment, vendor proof verification, owner approval, preparing/signing/submitting a payment, reading a decision and reading verifier state. Keep signing outside the model. A second agent or optional MCP gateway must obey identical contract policy and read the same receipts. The product names and proposed adapter signatures in brief §13 belong to Guardian.

## Build acceptance and evidence

Every Gate 1 check and every named test in brief §15 needs a record. Preserve the [original test definitions](project-brief.md#15-security-acceptance-matrix-replaces-all-earlier-conflicting-lists), including expected results. Record source commit, compiler/EVM target, test invocation, environment, status and evidence location. Local unit/fuzz/invariant results establish behavior under test. Live ME receipts establish deployment and observed execution. Both are necessary for the submitted claims.

**Product validation target.** On the first usable Phase 03 flow, one payment operator processes a synthetic invoice and one independent reviewer inspects the evidence without a wallet. Ask each to identify the intended supplier, actual recipient, whether funds moved and what the ME ID observation establishes. Record unaided answers, completion, elapsed time and first confusion. Correct and retest unclear steps before recording. Phase 06 repeats the checks against the release candidate.

**Judge handoff requirements.** Provide the English project description, accessible repository and final commit, reproducible instructions, a 3–5 minute video with English narration or subtitles, access to the demo or a local run path, redacted identity evidence where applicable, and authentic records showing a core feature running on ME Network. Submit under the registered team name and captain’s ME ID. Existing projects must identify the baseline and event-period changes using commits. Submit by December 21, 2026 at 15:59 UTC / 21:29 IST. Maintain review access for December 24. The detailed schedule lists Demo Day on January 15, 2027. [Official HARBOR requirements](https://www.mec.me/en-US/hackathon/harbor)

**Change control.** The v3.3 brief governs scope and contract behavior. Record any changed guarantee or reduced scope in the versioned brief, update the acceptance tests, verifier copy, evidence and demo together, and record the decision in the delivery plan. Each public claim needs an owner, a test and an artifact.
