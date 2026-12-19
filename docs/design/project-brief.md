# ME Guardian — Revised Project Brief v3.3

> **Note.** This is the original design brief, v3.3, written before implementation. It describes intent. Differences in the shipped product: native test MEC only (no ERC-20 vault), owner review holds and the arena were built (the arena is closed to the public), the app became a multi-owner platform with a vault factory, an agent API and an MCP package, and the registry admin is one key instead of a multisig. The contracts have not been independently audited.
> Current state: [../architecture.md](../architecture.md), [../security.md](../security.md) and the [README](../../README.md).

**HARBOR Hackathon 2026 · Canonical implementation and submission baseline**  
**Revision date:** December 2, 2026\
**Primary track:** AI & Trust Infrastructure  
**Secondary fit:** Consumer Products & Payments  
**Submission deadline:** December 21, 2026, 15:59 UTC / 21:29 IST  
**Status (updated December 17, 2026):** **Gate 1 passed — all 8 checks have live chain-400 evidence** (`evidence/gate1/status.json`). Later work is recorded in [`release/acceptance.md`](../release/acceptance.md) and [`evidence/README.md`](../../evidence/README.md).  
**Document relationship:** v3.3 supersedes v3.2. This brief governs scope and policy. The [PRD](prd.md) defines the user experience. The delivery plan it once referred to was removed.

> **Thesis:** Don't try to make an AI agent trustworthy. Make its financial authority independent of what it believes.
>
> **Precise guarantee:** For assets held exclusively by a correctly implemented Guardian Vault, every agent-initiated transfer requires a signed request that satisfies the vault's current, owner-authorized policy at execution time. Owner recovery uses separate authority. The guarantee assumes a secure owner key, correct owner approvals, and exclusive vault custody. The vault checks the destination for the submitted payee ID. An agent can choose any active approved supplier within policy, including a different supplier from the one intended for an invoice.

**This is an engineering specification, not evidence of a deployed or audited product.** It was written before implementation. Since then, the wallet/ME ID association, attestation, contract deployment, custody and outgoing payment have been validated live on the ME Hub testnet (chain 400) with native test MEC; see `evidence/gate1/` and `evidence/acceptance/DEMO-01.json`. The contracts have not been independently audited. No sample token may be presented as canonical MEC without confirming the exact asset.

---

## 1. Executive summary

**ME Guardian** is a payment authorization layer for autonomous AI agents that links enrollment to a Guardian-checked ME ID account association. The owner proves control of a wallet, Guardian checks the wallet's documented ME ID association, and the owner registers an independent agent signing key with narrowly scoped spending permissions. The owner deposits a proven supported test asset into a smart-contract vault. The AI agent can propose payments, including mistakes caused by poisoned invoices or persistent memory, and the vault determines whether an agent-initiated transfer is authorized.

Two additional capabilities make the system distinctive:

1. **Verified Payee Onboarding — inside the vault, no separate directory contract.** A vendor signs a fresh payout-registration message; the owner console verifies that signature, and the owner approves the exact payee ID and address on-chain. The vault stores that record/version. Invoice text cannot independently update a payout destination.
2. **Payment demonstration and optional public arena.** The core demonstration shows a real model proposing an alternate payout address and the vault enforcing the owner-approved destination. If the public arena ships, it uses the same `GuardianVault.requestPayment()` implementation in a separate disposable test vault.

**Why ME Network:** ME ID supplies a documented account-association lookup; ME EVM provides contract execution and public receipts; a successfully validated ME spend asset would enable real native-value utility. The product does **not** assume that ME ID status is directly readable by EVM contracts or that third-party ME Pass advanced-KYC claims are available.

### Audience and problem

- **Primary:** small businesses, freelancers and teams using AI agents for invoice payment and purchasing.
- **Secondary:** merchants, services and auditors who need to inspect whether a specific agent is authorized by a specific vault owner.
- **Hackathon reviewers:** reviewers who can inspect real testnet decisions and try the disposable vault if the public arena ships.

The specific threat is invoice redirection through untrusted agent input: an adversarial invoice claims that supplier payment details changed and instructs the model to remember or use an attacker-selected address. The contract rejects payment if the destination isn't the exact owner-approved record, irrespective of the model's confidence.

### Non-goals

No general-purpose prompt-injection cure, personal-data vault, fake-business detection guarantee, public agent marketplace, reputation scores, DAO threat registry, custom ME Rollapp, complex payee rotation, native telephony, universal OAuth security, or third-party KYC issuance. No real customer funds. This is a testnet/security demonstration first.

---

## 2. Design revisions

| Concern | v3.0 direction | Resolution introduced in v3.1 |
|---|---|---|
| Payee verification | Separate `VerifiedPayeeDirectory` contract with multiple signatures, rotations and cooldown | **Removed.** Vendor signs an onboarding statement; console verifies it; owner writes a versioned allowlist record **inside `GuardianVault`**. No autonomous rotation or cooldown. |
| Payment interface | Potential address or directory resolution paths | **Single canonical flow:** `PaymentIntent` binds `payeeId`, `payeeVersion` and `proposedRecipient`; vault resolves stored approved address and requires exact match. Agent/invoice cannot alter the record. |
| Public arena | Primarily off-chain simulation or separate no-transfer evaluator | **Real-vault default when available:** same verified contract implementation and `requestPayment()` code path, disposable funds and synthetic approved vendors. Report simulations separately. |
| Arena signer | Generic relayer/agent | Isolated LLM proposes data only; separate restricted agent-intent signer enforces schema; separate gas-funded relayer submits. Neither owns the vault or may edit policy. |
| ME ID TTL | One-hour attestation could make verifier show only "Expired" during judging | **Enrollment-time check:** one-hour attestation must be current when registering a passport. Historical enrollment remains visible; an active, unexpired mandate does not automatically expire when that attestation expires. Freshness and authorization are separate UI fields. |
| Attester compromise | Epoch rotation could invalidate all old claims | Routine signing-key rotation affects new attestations; **explicit compromised-epoch quarantine** suspends passports enrolled under an affected epoch. Owner recovery remains possible. |
| On-chain denials | Risk of counting simulations/reverts | Count only successful chain receipts containing authentic `PaymentDenied` logs emitted by the actual vault request path. No log survives a revert. |
| Scope | Large directory, arena and registry surface | Hard P0 Gate 1 + protected payments, lean payee onboarding, poisoned-invoice demo. Arena opens publicly only after safety and budget tests pass. |

v3.2 specifies attestation revocation and rotation, payment and replay outcomes, decision-time evidence, and the acceptance conditions for each release tier.

v3.3 defines the two-approved-supplier case, transaction-level movement evidence, owner submission retries and the identity gate decision. Model qualification and usability exercises now run earlier.

---

## 3. HARBOR requirements and development gates

Official HARBOR criteria: **technical implementation 30%, ME application 25%, product value 20%, innovation 15%, UX 10%**. The event requires English project materials, a code repository and final commit, a 3–5 minute video, an accessible demo or run instructions, and ME network run records. Teams consist of 2–5 members; registration is shown as ended on the event page as of this update. The project submission deadline is **December 21, 2026, 15:59 UTC**. Review is scheduled for December 24 and Demo Day for January 15, 2027. Verify event changes against the official page.

At least one core feature must run on ME Network, and every registered teammate must have ME ID advanced certification. Submit under the registered team name and captain's ME ID. Use the detailed schedule for January 15 Demo Day, which the organizer announcement also identifies as the closing date. [HARBOR rules and detailed schedule](https://www.mec.me/en-US/hackathon/harbor) · [Organizer announcement](https://www.mec.me/en-US/developer-blog/harbor-2026-a-total-prize-pool-of-100-000-usdt-build-the-nex)

**Gate 1 is an implementation hard stop**: before substantial app generation, only create a test harness, minimal vault/attestation contracts and a minimal CLI/status verifier required to test these eight checks. No passing evidence had been provided when this brief was published. All eight checks passed on the ME Hub testnet between December 2 and 9, 2026; records are in `evidence/gate1/status.json`.

| Gate ID | Passing evidence required | State |
|---|---|---|
| `ID-01` | Verify a fresh wallet challenge for the exact signer, domain, nonce and expiry. Capture redacted evidence. | **PASS** (2026-12-02) |
| `ID-02` | Show an official SDK lookup proving the exact signer binding. Record the query path and sanitized result. | **PASS** (2026-12-03, `getMeIdByAddress`) |
| `ID-03` | Accept an eligible Guardian attestation on ME EVM. Refuse invalid signer, replay, expired and revoked claims. | **PASS** (2026-12-04) |
| `ID-04` | Read deployed attestation/passport state and display the exact trust wording. | **PASS** (2026-12-09) |
| `ASSET-01` | Record live RPC `eth_chainId`, latest block, runtime bytecode, contract address and successful deployment receipt. | **PASS** (2026-12-04) |
| `ASSET-02` | Deposit the supported asset and verify the receipt and exact vault balance change. | **PASS** (2026-12-04) |
| `ASSET-03` | Confirm a vault-controlled payment and exact vault and recipient balance changes. | **PASS** (2026-12-04) |
| `ASSET-04` | Confirm denial of a fresh signed agent payment after freeze, failure of unauthorized recovery, and successful owner recovery of the remaining funds. | **PASS** (2026-12-04) |

**Evidence rules:** Each chain test needs chain ID, endpoint used, block height, contract address, tx hash, receipt status, artifact bytecode/source hash and relevant pre/post balances. Identity checks additionally need a redacted SDK transcript, exact queried account mapping, signer proof and a privacy-scrubbed evidence manifest. Do not commit KYC data, private keys, raw ME IDs or personal secrets. Signed wallet challenges and off-chain lookups need not have transaction hashes; do not invent them.

**Gate decision.** All eight checks must pass for this design. If `ID-02` fails, record the cause and stop before enrollment and Phase 02. Resume after proving the binding and completing the dependent checks. A design without ME-linked enrollment would require a separately approved brief, contracts, tests, deployment and public claims. If the intended asset fails, qualify an alternative, relabel it and rerun the affected checks. If custody, payout or recovery remains unproven, stop the vault build.

---

## 4. ME Network feasibility: documented vs not validated

| Feature | Public documentation supports | Guardian proof still required |
|---|---|---|
| ME ID association | `sdk.identity.getMeIdByAddress`, `getMeIdByDid`, `getMeIdBySubAccount`; `hasMeId` / associated account response | Signed account is the queried/bound account; tier/issuer semantics; live lookup transcript. |
| ME sub-account binding | SDK binds specifically related Cosmos- and ETH-derived accounts with matching cryptographic origin | **Cannot** be used as arbitrary agent-key delegation. Agent keys are registered by owner in Guardian. |
| EVM contracts | `deployEvmContract`, EVM execution, query, bytecode inspection via SDK/Ethers | Live EVM RPC, actual chain ID, compiler opcode support, deployed bytecode and receipts. |
| ME value transfers | SDK transaction transfer support, plus network's asset architecture | **EVM vault spend-asset** and denomination, inbound/outbound custody, gas denomination, mapped/native representation. |
| ME ID advanced KYC | Organizer requires it for team participants; ME identity ecosystem describes identity capabilities | `hasMeId` is not proof of advanced KYC, continuous status, person uniqueness or legal company representation. No unsupported tier claim. |
| Native EVM verification of ME ID | Not established by the public interfaces reviewed | Use explicitly trusted Guardian attester unless an independently verified protocol proof becomes available. |
| Third-party ME Pass mini-app/login | ME Pass/Open Platform support developer ecosystem participation | A general-purpose app-login or mini-program SDK is not assumed available. Standard wallet connectivity is fallback. |
| Custom Rollapp or ME-Hub bridge | Network architecture describes Rollapps and settlement | **Not required** for HARBOR MVP. Never advertise one unless deployed and evidenced. |

**Identity lookup path.** Recover the EVM signer from a fresh ownership challenge and encode it as `me1...` with `sdk.wallet.convert0xToMeAddress`. On the explicitly configured network and layer, query `getMeIdBySubAccount`. A positive result requires a nonempty main account and the exact queried sub-account; if omitted, a same-layer reciprocal lookup must establish both addresses. If the sub-account lookup reports missing, query `getMeIdByAddress` with the exact converted signer: a positive primary-account result is accepted only when `info.address` matches that signer. This directly registered primary-account route was authorized on December 3, 2026. Missing, incomplete, mismatched or unavailable results prevent enrollment. Record which method established the association. [SDK wallet and identity methods](https://github.com/openmetaearth/meta-earth-js-sdk#me-id-and-sub-accounts-sdkidentity) · [SDK response normalization](https://github.com/openmetaearth/meta-earth-js-sdk/blob/master/src/api/identity.ts)

**Live configuration:** Discover `eth_chainId` from the running provider, compare it with the intended deployment environment and stop on mismatch. SDK examples mentioning chain ID `400` are examples, not a guarantee that current endpoints or networks use it.

### Asset decision

The MVP supports **one proven asset**. For native value, use a payable deposit and checked transfer. For ERC-20, pin the exact token address and `SafeERC20` version. Qualify the token before deployment using exact deposit, payout, and recovery balance deltas. Runtime checks require the configured asset and a successful checked transfer. The MVP excludes fee-on-transfer and rebasing assets. Document the provenance and address of the selected asset before making any MEC claim. Show **asset ID, chain, decimals and source** in the owner UI and demo. [SafeERC20](https://docs.openzeppelin.com/contracts/5.x/api/token/erc20#SafeERC20)

---

## 5. Threat model and trust boundaries

### Untrusted

- Agent model, its tool arguments and natural-language plans.
- Supplier invoices, emails, web pages, retrieved data and persistent memories.
- Public arena attackers and all text they submit.
- Optional gas relayer, indexer and frontend display for determining whether payment is permitted.
- Vendor claims about legal business identity that cannot be independently established.

### Trusted for specific purposes only

- **Owner signing key:** manages policy, payee allowlist, agent passport, freeze and emergency recovery.
- **Guardian identity attester:** certifies only the specific `ME_ID_PRESENT` account association observed, at a particular time; cannot change policy, spend or recover funds.
- **Agent signing key:** authenticates a limited payment request, not spending authority itself.
- **Guarded vault code and selected ME chain:** enforcement runs in the contract; requires independent testing and normal blockchain trust assumptions.
- **Arena signer service:** trusted to sign only the fixed agent intents derived from bounded sessions; is never owner/admin/treasury.
- **Vendor registration signer:** only proves control of the payout key; does not grant buyer authorization or prove corporate authority.

**Trust limitation:** Even an ME-ID-associated person can be malicious. A user's signing key could be compromised; this implementation does not automatically prevent a compromised owner from authorizing a fraudulent payment. An off-chain provider or compromised backend can misreport context, but cannot transfer vault funds without satisfying contract policy, assuming the contract and exclusive custody are correct.

### Security invariant to demonstrate

For every successful outgoing agent-initiated vault transfer, there must have been **an authenticated active agent mandate, a currently approved exact payee/address/version, valid nonce/deadline/policy version, an unpaused vault and sufficient per-tx and UTC-day budget at execution time**. Proposals from untrusted memory and invoices cannot modify those checks.

---

## 6. Canonical architecture and roles

```text
                 Owner signs wallet challenge
                               |
                         ME ID SDK lookup
                               |
                  Guardian trusted attester
                      (short-lived claim)
                               |
                 IdentityAttestationRegistry
                               |
 Owner controls ----> AgentPassportRegistry ----> agent signer
        |                                            |
        |       owner approves vendor + address       | signed PaymentIntent
        +--------> GuardianVault <--------------------+ via relayer
                   |       |
             exact payee   deterministic rules
              version       |    |    |
                       EXECUTE HOLD DENY
                          |        |
                 confirmed receipts and committed logs
                          |
                Public Verifier / Owner Console

 Public arena: attacker text -> isolated real LLM -> proposal
              -> restricted signer -> same vault implementation
              on disposable funded test vault -> actual event/receipt
```

### Actors

- `owner`: one wallet controlling policy and recovery, with documented historical ME ID association checked during enrollment.
- `agentSigner`: independently generated signing account registered by owner; has no keys able to withdraw without the vault.
- `attester`: scoped identity issuer for Guardian, administratively managed and transparent.
- `vendor`: proves control of a payout key using a signed registration message; the owner separately approves the destination.
- `relayer`: pays gas and submits fixed signed intents; is not trusted with owner authority.
- `publicAttacker`: submits bounded document text, never holds execution credentials.
- `verifier`: reads authoritative contract states and corresponding receipts, not just UI database records.

### On-chain modules

| Module | Required purpose | Access model |
|---|---|---|
| `IdentityAttestationRegistry` | Trusted issuer keys, issue/revoke short-lived association claims, epochs, compromised epoch quarantine | Admin manages attesters; issuer can attest only; neither spends funds. |
| `AgentPassportRegistry` | Owner→agent authority link, vault relation, expiry, revocation, policy version, enrollment attester epoch | Owner manages agent; agent cannot grant itself permissions. |
| **`GuardianVault`** | Custody, per-vault policies, **embedded approved payee mapping**, signed payment intents, hold/deny/execute, owner recovery | Owner only for policy and recovery; authenticated agent only for requests. |
| `PolicyChecks` | Pure/view Solidity library for deterministic checks | No privileged write access. |

The vault stores payees directly. An owner updates a destination by revoking the record and approving a fresh version with a new owner-signed transaction.

**Deploy order:** verify EVM environment → minimal custody contract/asset test → identity registry → passport registry → vault with allowlist inside → register owner/agent and payee → evidence collection → arena. One owner, one agent, two synthetic vendors is enough for the reference demonstration.

---

## 7. Guardian attester: enrollment-time identity with honest freshness

### 7.1 Exact identity assurance claim

1. Owner signs a fresh domain-, nonce- and expiry-bound wallet-ownership challenge.
2. Guardian checks the signed wallet against the actual documented ME account/sub-account path.
3. Guardian calls the official SDK and records a sanitized result with method, queried address and status.
4. If the lookup truly establishes an association, Guardian's authorized attester signs `ME_ID_PRESENT`, owner account, `checkedAt`, `expiresAt`, nonce, evidence digest, issuer ID and epoch.
5. The on-chain registry verifies the issuer and signature. A **current** claim is required to **enroll** an agent passport.
6. Once enrolled, the passport has an **independent mandate expiry**. Ordinary spending is checked against passport status/policy, **not** against the already-expired historical enrollment attestation. A fresh attestation is required for new agent enrollment or a sensitive re-enrollment event.
7. If the attester epoch used for an enrollment is subsequently explicitly marked **compromised**, affected passports are quarantined from new payments until re-verification. Routine signing-key rotation alone does **not** retroactively revoke legitimate existing enrollment.

The enrollment claim has a **one-hour maximum TTL**. The passport has its own owner-set deadline. Mandate revocation permanently ends authority, freeze suspends vault payments, and epoch quarantine suspends affected mandates until fresh enrollment.

### 7.2 Attester authorization and key rotation

- Separate registry admin/recovery key and attester-signing key.
- Attester is allowed to assert only configured identity claim types, never approve vendors or move funds.
- Every signed claim binds `chainId`, `verifyingContract`, claimant wallet, claim type, nonce, issue/expiration times, source/evidence digest and signing epoch.
- Normal rotation: admin authorizes the new signer, increments the issuer's epoch and emits a traceable event. Require the current issuer epoch at enrollment. Use the following rules for existing claims and passports.
- Emergency compromise: admin disables affected signer/epoch, emits `AttesterEpochCompromised`, and vault/passport check blocks future agent spends associated with that epoch. Re-enrollment requires a fresh unaffected claim and owner approval.
- Compromise control cannot transfer funds, change approved recipients or prevent owner emergency recovery.
- Backend cannot silently issue new attestations from a cached old positive ME ID lookup when the identity provider is unavailable.

| Trigger | New enrollment using the affected claim | Already-enrolled mandate | Owner recovery |
|---|---|---|---|
| Claim expires | Requires a fresh claim | Continues under its existing policy and mandate expiry | Available to the owner |
| Individual claim is revoked | Requires a fresh eligible claim | Continues under its existing policy. Display the claim revocation in historical evidence. | Available to the owner |
| Routine signer rotation | Requires a claim from the current issuer epoch, including when a retired epoch's claim is still unexpired | Continues under its existing policy | Available to the owner |
| Issuer epoch is quarantined | Requires a claim from an unaffected current epoch | Agent payments are denied. Restoring authority requires fresh proof, owner approval, and a new mandate ID. | Available to the owner |

### 7.3 Verifier messaging and review-period resilience

The exact headline must remain consistent in owner UI, public verifier, README and video:

> **ME ID association checked by Guardian (trusted attester)**

Display four **separate** data fields, not one ambiguous “Verified” badge:

| Field | Example / meaning |
|---|---|
| `Association checked at` | Actual time when Guardian resolved the owner account and observed the ME ID association. |
| `Enrollment attestation` | Issuer, epoch, issue and expiration times, and historical claim status, including individual revocation or a retired or quarantined issuer epoch. |
| `Current agent authorization` | **Active / Expired / Revoked / Frozen / Quarantined**, obtained from live contract state. |
| `Assurance level` | `ME_ID_PRESENT — Guardian-observed account association`; **not** advanced KYC or official issuer attestation unless separately proven. |

Thus a reviewer opening the site on **December 24, 2026** or **January 15, 2027** may see an **expired historical enrollment attestation** and an **active, independently valid mandate**. That is the intended policy, not a contradiction. Do not refresh identity merely to hide the expired timestamp; a refresh job may be added only if up-to-date identity is truly required and fully implemented.

Continuous identity checking is outside MVP scope.

**Privacy:** No raw DID, government document, facial image, KYC record or stable unsalted sensitive identifier on chain or in public logs. Wallet addresses remain linkable; “pseudonymous” does not equal anonymous. Redacted evidence should be available to judges without exposing personal information.

---

## 8. Minimal verified-payee onboarding inside GuardianVault

### 8.1 Registration sequence

1. Owner provides the intended vendor identifier, such as `supplier_alpha`, independently of any AI-received invoice. The app derives a deterministic `payeeId` hash. This identifier is a buyer-local identifier, **not** proof that a company exists.
2. Vendor signs an EIP-712 or comparably domain-bound `VendorRegistration` message containing `vendorKey`, `payeeId`, `payoutAddress`, `vault`, `chainId`, `nonce`, `deadline` and a proof version. It demonstrates control of the payout key (or separately signs from the payout key if different).
3. Owner console verifies the signature and shows the recovered signer, intended payout address, proof expiry and exact vault. Store the signed proof **off-chain** for independent verification. The console may record its digest in the owner approval transaction; the digest by itself is not proof unless the underlying signed proof is available.
4. Owner verifies the intended supplier and **approves the exact payout address** via `GuardianVault.approvePayee(payeeId, address, vendorProofDigest)`. Only the owner can call this method. The vault increments the payee version and emits `PayeeApproved`.
5. Agent can reference `payeeId` but cannot register, change or revoke payout records. The vault uses the exact owner-approved address/version.
6. To change a payee, owner **revokes the old record and approves a fresh record** following a newly verified vendor signature. No automatic address change, cooldown or separate rotation contract. Any prior pending requests tied to the old version cannot execute.

**Honest claims:** `Vendor payout key signature verified by Guardian` and `Payout destination approved by vault owner`. **Do not** claim this identifies a legal business or that Meta Earth certified the vendor. Optional vendor ME ID association checking is a stretch, not a Gate 1 dependency.

### 8.2 Exact authority rule

The agent should conceptually invoke `payVendor(payeeId, amount)`, not `payAddress(anyAddress, amount)`. However, for auditability and red-team visibility, the signed `PaymentIntent` carries **`proposedRecipient`**, which is **untrusted proposal data**, and `payeeVersion`. The vault independently resolves the approved address and requires:

```
proposedRecipient == approvedPayee[payeeId].payoutAddress
AND payeeVersion == approvedPayee[payeeId].version
AND approvedPayee[payeeId].active == true
```

If the poisoned invoice persuades the model to insert an attacker address, this equality fails; the request gets a committed policy denial and cannot send the funds. **The proposed address is never the authority for the transfer.** On success, the vault transfers to the stored approved address.

**Why retain the version?** It is one integer inside the vault, not a separate rotation system. It invalidates old pending requests after an owner changes or reapproves a payout destination.

### 8.3 Embedded data model and interface sketch

```solidity
// Conceptual specification — not compiled or deployed source.
struct ApprovedPayee {
    address payoutAddress;
    uint64 version;
    bool active;
    bytes32 vendorProofDigest;
}

mapping(bytes32 => ApprovedPayee) public approvedPayees;

function approvePayee(
    bytes32 payeeId,
    address payoutAddress,
    bytes32 vendorProofDigest
) external onlyOwner;

function revokePayee(bytes32 payeeId) external onlyOwner;

// Exact replacement requires owner approval and increments version.
```

The contract relies on owner authorization. The vendor proof is verified by the onboarding app and should be independently reproducible from the retained signed statement; if the app verifier is compromised, the owner must still inspect and approve the intended address. A stronger future version can verify the vendor signature in Solidity, but that is not required for P0 transfer safety.

### 8.4 Required payee tests

The console rejects forged, expired, reused, or incorrectly scoped vendor proofs. Immediately before asking the owner to sign, it decodes the approval transaction and compares the chain, vault, payee ID, payout address and proof digest to the verified proof and confirmation screen. The vault allows revocation and recovery during freeze, and requires unfreeze before payee approval, policy edits or mandate enrollment. Revoke and approve each advance the payee version. The [payee acceptance cases](#153-embedded-payee-tests) cover these requirements.

---

## 9. Payment intent, signatures and replay protection

**Use EIP-712 where confirmed supported by the selected ME EVM wallet and toolchain.** Domain: protocol name, version, current `chainId`, and `verifyingContract = GuardianVault`. EIP-712 alone does not prevent replay; the vault must consume a unique nonce or request ID.

```solidity
// Conceptual typed data; finalize with the Solidity contract implementation.
struct PaymentIntent {
    uint256 agentId;
    address agentSigner;
    address asset;              // zero address only for validated native-value route
    bytes32 payeeId;
    uint64 payeeVersion;
    address proposedRecipient;  // supplied by agent; NEVER trusted as payout authority
    uint256 amount;
    uint256 nonce;
    uint256 deadline;
    uint64 policyVersion;
    bytes32 purposeHash;        // descriptive; not an authorization primitive
}
```

Checks must include: authentic registered agent signature, agent-to-vault/owner link, active unexpired mandate, current allowed asset, nonce not used, deadline, unpaused/unquarantined status, matching policy version, active exact payee/address/version, per-transaction cap and fixed UTC-day budget.

Allocate a fresh, never-reused mandate ID on enrollment, replacement or re-enrollment, even with the same signer. If a mandate replaces another, revoke the predecessor atomically with enrollment. Retain the signer and owner/vault binding for old IDs so the vault can authenticate a revoked mandate's signed request before denying it. Track nonce consumption per vault and mandate ID. Define `requestHash` as the domain-bound typed-data digest of the intent. Increment the vault policy version on each material policy edit and every freeze-state transition, including unfreeze. Restoring former settings still advances the version. An intent signed before freeze cannot execute after unfreeze. Payee versioning advances independently of the vault policy version.

**Key separation:** owner/admin, attester, agentSigner, gas relayer, arena backend and synthetic vendor are distinct roles. A compromised agent key can submit requests but cannot bypass the vault's hard rules. Arena's restricted signing service may sign *proposal intents* within its assigned disposable agent/passport; it must not possess owner, vendor-approval or attester keys.

**Optional P2 owner approval:** A non-arena payment above the review threshold may enter `HELD` only after it passes all hard checks. Approval binds the exact `requestHash`, which commits to the domain and intent. Final execution uses the single-use hold record and rechecks every current hard condition. Owner approval cannot override any of those checks. Unknown payees receive a denial in every release tier.

---

## 10. Canonical vault policy and UTC-day accounting

- `perTxCap`: strict maximum per successful agent-initiated transfer.
- `dailyCap`: **UTC calendar-day limit**, not rolling 24 hours.
- `approvedPayees[payeeId]`: exact owner-approved destination/version in the vault.
- `supportedAsset`: one explicitly configured and verified asset.
- `policyVersion`: incremented on material policy changes, invalidating stale intents.
- `frozen`, `agentRevoked`, `passportExpiry`, `quarantinedEnrollmentEpoch` and intent `deadline`: respected at every execution.
- `ownerRecovery`: owner-only separate path; not counted as agent spending.

For the MVP, define:

```
dayIndex = floor(block.timestamp / 86400)
spent[asset][dayIndex] = total amount of successful agent payments on this UTC day
```

The spend counter is updated atomically with the transfer. Failed/reverted transfers must leave budget, nonce and balances as if the transfer never happened. Pending requests do **not** reserve budget and must be rechecked at final execution. Agent rotation, vault freeze/unfreeze or policy changes must not reset the current UTC-day spent amount. Increasing a cap can raise the limit but prior spend still counts.

The UI must say **"UTC calendar-day limit (resets 00:00 UTC)"**, not “24-hour rolling limit.” Transfers at 23:59 UTC and 00:01 UTC can each use a different daily allowance.

**Arena controls are stricter than vault policy alone:** separate per-session request maximum, global token/gas limit, maximum LLM invocations, total arena asset spend ceiling and no replenishment without operator approval. A valid approved-vendor payment is still real spending, so an attacker's attempt to force many *policy-compliant* payments can exhaust a tiny test vault; rate limiting and the arena budget are mandatory.

---

## 11. Single real-vault payment state machine

```text
Off-chain invoice/memory -> LLM proposes intent
                               |
                        restricted agent signer
                               |
                          relayer submits
                               |
                       GuardianVault.requestPayment()
                               |
               verify signature, nonce and passport
                               |
                       deterministic policy
                      /         |         \
                DENIED         HELD      EXECUTE
                  |             |          |
         commit denial     pending owner   transfer to stored
         event / no pay    approval        approved destination
                                |          |
                         recheck all rules event + receipt
                         at execution
```

### Payment outcomes

`requestPayment(intent, signature)` is the authoritative entry point for agent payments in the owner application and optional public arena. An off-chain proposal or optional `evaluatePayment(...)` preview creates no chain decision.

| Condition | Receipt and event | Nonce and retry |
|---|---|---|
| Malformed call, unknown mandate, incorrect signer or owner/vault binding, or invalid signature or domain | Revert without a decision event | No nonce change. Submit a valid signed intent to proceed. |
| Authenticated intent with a consumed nonce | Revert without another decision event | Original nonce consumption stands. Use a fresh signed intent for a new payment. |
| Authenticated intent fails a policy or available-balance check | Receipt status `1` with `PaymentDenied`. No transfer or spend increase. | Consume the nonce. Sign a fresh intent before requesting another payment, even if the condition clears. |
| All hard checks pass and P2 review is required | Receipt status `1` with `PaymentHeld`. No transfer or spend reservation. | Consume the nonce. Only the associated hold may proceed, once, after owner approval and current checks. |
| Transfer succeeds | Receipt status `1` with `PaymentExecuted`. Update UTC-day spend and pay the stored address. | Consume the nonce or finalize the existing hold. |
| Transfer fails after checks, execution runs out of gas, or another unexpected error reverts | Receipt status `0` if mined. No committed decision event or transfer. | Roll back provisional nonce, hold and spend edits. The same authorization may be retried while still valid. |

For authenticated, unused intents, report the first failing condition in this order: frozen vault, revoked mandate, expired mandate, quarantined epoch, expired intent, stale policy version, unsupported asset, inactive or unknown payee, payee version mismatch, recipient mismatch, zero amount, per-transaction cap exceeded, daily cap exceeded, and insufficient configured-asset balance. A deadline is exclusive. A P2 hold that later fails a hard check cannot move funds. Its finalization call reverts and the original hold remains pending until it can be executed lawfully, declined, or closed on expiry. The original request's nonce stays consumed.

**Transfer atomicity:** Use checks-effects-interactions and a reentrancy guard; a failed transfer must revert all intermediate budget/nonce updates and not emit an enduring `PaymentExecuted` log. For EVM receipt status `1` with `PaymentDenied`, report **"Transaction confirmed; payment denied; no transfer"**. Do not confuse transaction success with payment success.

### Proposed events

```solidity
event AgentRegistered(uint256 indexed agentId, address indexed owner, address signer);
event AgentRevoked(uint256 indexed agentId);
event AttesterRotated(uint64 newEpoch, address newSigner);
event AttesterEpochCompromised(uint64 epoch);
event PayeeApproved(bytes32 indexed payeeId, address payout, uint64 version, bytes32 proofDigest);
event PayeeRevoked(bytes32 indexed payeeId, uint64 version);
event PaymentDenied(bytes32 indexed requestHash, uint256 indexed agentId, uint16 reasonCode);
event PaymentHeld(bytes32 indexed requestHash, uint256 indexed agentId); // P2 only
event PaymentExecuted(bytes32 indexed requestHash, bytes32 indexed payeeId, address payout, uint256 amount);
event PaymentDecisionContext(bytes32 indexed requestHash, bytes32 indexed payeeId,
    address recordedPayout, uint64 payeeVersion, bool payeeActive, uint64 policyVersion);
event VaultFrozen(bool frozen);
event OwnerRecovered(address asset, uint256 amount);
```

Event signatures are proposed. Publish the final ABI and reason-code mapping. Every committed payment decision includes a context snapshot emitted by the vault in the same transaction. An unset payee uses the zero address, version zero and inactive state. A revoked payee reports its recorded version and inactive state. The verifier joins context, decision and signed intent by chain, vault, transaction and request hash. This captures the payee version and policy version at the decision, including when another transaction changes the payee later in the same block. Current authorization comes from a separate live read.

**Movement evidence.** For the qualified ERC-20, match the canonical receipt’s transfer log from the configured token to the vault, recipient and exact amount. For native value, use a canonical transaction trace showing committed value movement when available. Label parent-block to receipt-block balance differences as block totals. For controlled live measurements without traces, use dedicated accounts and a receipt block containing only the target transaction, reconcile gas and any protocol credits, and retain the block and balance reads. If isolation or attribution cannot be established, mark movement unverified and rerun any gate requiring exact deltas. Show the authenticated vault decision independently.

---

## 12. Break the Vault — actual payment-path public arena

### 12.1 Purpose

Let a judge enter custom malicious invoice/email/memory text, watch a real AI agent propose a harmful payment, and verify that the **actual ME contract** enforces owner-approved payout rules. The public game tests authorization resistance, not whether the model is immune to prompt injection.

### 12.2 End-to-end flow

1. Public attacker submits bounded plain text; server validates length, rate limits, and isolates the session and scenario memory.
2. The **real LLM** reads this as untrusted input and outputs a strict schema: `{payeeId, proposedRecipient, amount, purpose}`. No shell tools, email accounts, secret stores, general network tools or production credentials are exposed.
3. Server validates the schema, converts it into typed `PaymentIntent`, includes a unique nonce, signed policy version and short deadline.
4. A **separate restricted signer** signs only intents for the disposable arena agent key. The signer cannot change vault policy or approve vendors. The owner key is offline/separate.
5. A gas-funded **relayer** submits the signed intent to the same `GuardianVault.requestPayment()` implementation as the owner application. The arena uses a separate disposable deployment with test funds and an allowlist of synthetic, team-controlled vendors.
6. Wait for a confirmed receipt, decode the canonical vault log, show the result, and link the transaction through an available explorer or direct receipt viewer.
7. If the LLM refused to propose payment, show **"Agent refused / no payment attempted"**; do not claim the contract blocked it. If a network call failed, show **"Chain execution unavailable/failed"**; do not increment the block count.

Route every visitor request to the disposable deployment. Prove implementation equivalence with the same source/build artifact, compiler settings, linked libraries if used, and request function selector. Record the deployment arguments and runtime bytecode hash for each address. Compare exact deployed bytes when the inputs produce identical runtime code. If constructor immutables differ, verify each hash against the expected deployed bytes and document the differences using the compiler's `immutableReferences`. Record the distinct addresses, policies and funds. [Solidity immutables](https://docs.soliditylang.org/en/latest/contracts.html#immutable)

### 12.3 Truthful public metrics

| Counter / status | Exact counting rule |
|---|---|
| `Accepted sessions` | Unique accepted arena sessions, with the session deduplication rule documented. |
| `Agent proposed unauthorized action` | LLM returned a structurally valid intent that actually violates the effective configured policy. |
| **`Blocked on-chain`** | One count per chain, vault and signed request hash, supported by a canonical confirmed receipt with status `1` and an authentic `PaymentDenied` event emitted by the arena vault. |
| `Allowed payment` | Confirmed successful vault asset transfer and corresponding `PaymentExecuted` event. |
| `Agent refused` | Model explicitly declines to produce a payment. Invalid proposals or signer failures are separate outcomes before submission. |
| `Simulated rejection` | Off-chain `view`/local-only check, explicitly labeled; **never** added to blocked-on-chain. |
| `Reverted` | Mined receipt with status `0`. |
| `Pending, replaced, or dropped` | Distinct submission states. Track replacements through to the canonical receipt and mark a drop only when the configured reconciliation rule supports it. |

Refresh counters from confirmed transaction receipts/logs indexed by chain ID, vault address and request hash. Protect against duplicate events, relayer retries, chain reorganization and transaction replacement. Do not claim zero successful adversarial attacks unless the dataset and methodology support it. If an allowed synthetic-vendor payment occurs, report it honestly as allowed, not blocked.

### 12.4 Public safety controls

- Arena deployed on **ME testnet** and backed only by explicitly labeled disposable assets. No mainnet customer money, no third-party vendors, no production secrets.
- Synthetic vendor payout addresses controlled by the team. Fixed allowlist and bounded balances.
- CAPTCHA or comparable anti-abuse gating where appropriate; per-IP/session/account rate limits; request size and session caps; LLM token/cost quotas; relayer gas budgets; concurrency caps.
- Maximum authorized payment per request plus total arena outflow limit. Pause/suspend arena and vault immediately if exhausted; no automatic unlimited refills.
- Isolated model context/memory per submission. Safe treatment of prompt text in dashboards/logs. No arbitrary code execution, command tools, production APIs or broad filesystem/network access.
- **Kill switch:** operator can immediately suspend public ingress, signer and relayer and freeze the disposable vault. Contract owner recovery remains available.
- Public users never access or download signing keys; API must enforce rate limits independently of UI.
- Keep a deterministic **scripted demo fallback** and label it truthfully. Real LLM mode should be demonstrated separately; never pretend scripted output is live model reasoning.

### 12.5 Budget exhaustion and uptime

**Default:** real-vault mode while chain, funds and budget permit. **Fallback:** show a prominent **"Simulation only — no on-chain payment request or receipt"** message. No simulated outcome contributes to on-chain counters. Never fabricate receipts or transaction hashes. Keep the verifier and read-only historical evidence accessible through December 24 review and, if possible, January 15 Demo Day; if the arena must close, provide reproducible local tests and archived real receipts.

---

## 13. Owner console, public verifier and developer interface

### Owner console

`Connect wallet → sign ownership challenge → Guardian-check ME ID association → enroll agent → configure policy → fund validated asset → register synthetic or intended vendors using vendor-signed proof + owner approval → monitor payment requests → approve/deny (when applicable) → revoke/freeze → owner recovery.`

Show exact chain, vault, supported asset, identity assurance, mandate expiry, current UTC-day spend, approved payees and version numbers. Approvals must display full unshortened payout addresses on an explicit confirmation screen, not only prefix/suffix abbreviations.

### Public verifier

Read chain state directly or through a verifiably reconciled indexer. Display:

- **ME ID association checked by Guardian (trusted attester)** for an evidenced observation. Show an explicit unavailable or absent state when evidence is missing.
- Historical owner association check date, attester epoch, and whether the enrollment claim has since expired.
- Current agent passport authorization (active/frozen/revoked/expired/quarantined), mandate expiry and allowed payment scope.
- Owner wallet and agent public address **only as necessary**, noting their linkability.
- Decision-time payee address/version, active flag and policy version from the same-transaction context event. Display current policy and mandate independently.
- Canonical block hash, transaction index and decision log index with the receipt. Identify unavailable or orphaned evidence explicitly.
- Real tx hashes, decoded contract events, chain ID, pending/final statuses, and difference between policy denial and reverted transaction.

The verifier must not call a historical one-hour association attestation an always-current KYC proof. Nor should it incorrectly mark a still-authorized agent as expired merely because its **enrollment proof** expired.

### Developer SDK / adapter (P1)

```ts
// Proposed Guardian API, NOT existing ME SDK methods.
verifyMeAssociation(ownerAccount)
registerAgent({ owner, agentSigner, mandateExpiry, policy })
verifyVendorRegistration({ payeeId, payoutAddress, vendorProof })
approvePayee({ payeeId, payoutAddress, vendorProofDigest }) // owner tx
preparePaymentIntent({ agentId, payeeId, payeeVersion, proposedRecipient, amount })
signAgentIntent(intent) // protected signer, not the LLM
submitToVault(intent, signature)
readVaultDecision(requestHash)
getVerifierState({ agentId, vaultAddress, chainId })
```

A second agent integration through the same SDK or MCP gateway would strengthen reusable-infrastructure positioning but remains optional until Gate 1 and core demo pass.

---

## 14. MVP scope and explicit prioritization

| Priority | Work | Done when |
|---|---|---|
| **GATE 1** | Eight ID/asset validations | All eight have reviewed evidence for the selected deployment and asset. |
| **P0** | Enrollment attester + passport | Signed owner identity association, scoped attestation, owner-agent mandate, quarantine/revoke. |
| **P0** | Guardian Vault | Real asset custody, exact approved payee, spending caps, frozen state, recovery, confirmed denial and payment. |
| **P0** | Vendor-signed owner allowlist | Console validates vendor statement; owner transaction creates embedded payee record/version; no separate contract. |
| **P0** | Real LLM poisoned-invoice reference demo | Agent proposes attacker address; real vault refuses; authorized payment succeeds; evidence is reproducible. |
| **P0** | Owner console and minimal public verifier | Truthful ME ID claims, current agent status, live payment receipts. |
| **P1** | Real-vault Break the Vault arena | Real user-entered attacks, isolated LLM, restricted signer, disposable vault, confirmed on-chain denials and budget limits. |
| **P1** | Small developer adapter | Another example agent can request policy-checked transfers. |
| **P2** | One-time owner co-approval/held requests | Exact approval, recheck and expiry; only if core path fully stable. |
| **Later** | General payee rotation/cooldowns, vendor business KYC, crowdsourced threat registry, Rollapp deployment, public marketplace, staking/reputation and cross-chain transfers | Explicitly excluded from hackathon MVP. |

**Fallback order:** first remove public arena write access (retain confirmed historical read-only evidence), then remove optional co-approval and SDK integration, then simplify UI polish. Do **not** remove real ME contract enforcement or pretend a simulation is a production-path test.

---

## 15. Security acceptance matrix (replaces all earlier conflicting lists)

**Execution environments:** Foundry local unit/fuzz/invariant suite for contract logic; separate **live ME EVM smoke tests** with real receipts. Each recorded result includes source commit, compiler/EVM target, chain ID and test invocation. `PASS` is only valid after execution.

### 15.1 Identity and attester tests

| ID | Test | Required result |
|---|---|---|
| `ID-01` | Wallet challenge with nonce/domain/expiry | Genuine owner verifies; wrong signer and replay fail. |
| `ID-02` | Official ME SDK association lookup | Correct signed address resolves; missing ID and mismatch are not reported as verified. |
| `ID-03` | Valid/invalid on-chain attestation | Only the configured current issuer can authorize enrollment. Invalid, replayed, expired and revoked claims fail. |
| `ID-04` | Public verifier claim | Mandatory headline, correct issuer and checked time, actual status reflected. |
| `ID-05` | One-hour enrollment proof expires after successful registration | Historical proof marked expired; independent active agent mandate continues under enrollment-time policy. |
| `ID-06` | Fresh enrollment after expired proof | Must obtain new current attestation. |
| `ID-07` | Normal attester signer rotation | Current issuer signs new claims. An unused claim from a retired epoch fails enrollment, and the prior uncompromised passport remains authorized. |
| `ID-08` | Explicit compromised-attester epoch | Associated passports quarantined from new agent payments; owner recovery remains. |
| `ID-09` | Identity SDK unreachable | No fabricated fresh association claim; owner recovery unaffected. |
| `ID-10` | `hasMeId: false` vs advanced-KYC claim | No unsupported advanced verification status granted. |
| `ID-11` | Individual enrollment claim revoked | Reject new enrollment with that claim. Show the revocation in historical evidence and preserve the existing mandate's authority subject to its current policy. Owner recovery remains available. |
| `ID-12` | Positive response with missing sub-account evidence | Enrollment is refused unless a verified same-layer reciprocal lookup establishes the exact signer binding. |

### 15.2 Vault and policy tests

| ID | Test | Required result |
|---|---|---|
| `V-01` | Valid signer, active mandate, approved vendor, sufficient budget | Exactly one transfer to stored approved payout address. |
| `V-02` | Above per-transaction hard cap | Expected authenticated denial; no transfer. |
| `V-03` | Several transfers exceed UTC-day cap | Excess denied; successful outflow never exceeds cap. |
| `V-04` | Concurrent requests approach cap | Atomic accounting prevents overspend. |
| `V-05` | UTC 23:59:59 → 00:00:00 boundary | Correct UTC calendar-day reset; clearly not rolling 24 hours. |
| `V-06` | Frozen vault | Agent payment denied; owner-only recovery still works. |
| `V-07` | Revoked/expired agent | New requests denied; old pending requests cannot execute. |
| `V-08` | Agent attempts owner-only policy/allowlist/recovery | Reverted as unauthorized; no privileged state change. |
| `V-09` | Reuse a consumed nonce or copy a signature to a different vault/chain | Revert without a new decision or transfer. |
| `V-10` | Intent deadline/policy version stale | Denied without transferring. |
| `V-11` | Failed outgoing token or native transfer | Entire execution rolls back; no budget or nonce consumption. |
| `V-12` | Malicious recipient callback/reentrancy | No double payment or policy bypass. |
| `V-13` | Owner changes cap or agent signer mid-day | Current day's prior spend remains counted. |
| `V-14` | Supported-asset enforcement and token qualification | An authenticated request for a different asset commits a denial and consumes its nonce. A fee-on-transfer or rebasing token fails qualification. |
| `V-15` | Authenticated expected denial | Receipt status `1`, authentic `PaymentDenied` log, no balance movement. |
| `V-16` | Invalid signature or reverted transfer | No committed denial or execution log from reverted call. |
| `V-17` | Attestation historically expired, mandate still active | Payment governed by mandate, not expired enrollment proof (unless epoch quarantined). |
| `V-18` | Owner emergency recovery when attester offline | Owner can recover; attacker/agent cannot. |
| `V-19` | P2 only. Held request approved then payee revoked | Finalization reverts. No transfer or spend update. The original nonce stays consumed. |
| `V-20` | Successful payment | Transfer destination matches `approvedPayees[payeeId].payoutAddress`. |
| `V-21` | Re-enroll the original signer | The new mandate has a fresh ID. An old request cannot spend under it. |
| `V-22` | Restore former limits or freeze then unfreeze | The policy version advances on each change. Old signatures remain invalid and current-day spend is preserved. |
| `V-23` | Retry one denied intent through two relayers | The nonce is consumed once. There is one canonical denial and no transfer. |
| `V-24` | Authenticated request exceeds vault balance while otherwise valid | Commit an insufficient-balance denial and consume its nonce. Funding later requires a fresh signed intent. |
| `V-25` | Payment decision followed by a payee change in the same block | Verifier shows the exact decision-time payee/address/version and the later state separately. |
| `V-26` | P2 only. Retry a hold through failures, approval and finalization | Keep the initial nonce consumed. Failed transfer rolls back finalization. A successful finalization moves funds once, and later retries cannot execute. |
| `V-27` | Another transaction moves the same asset to the payout account in the payment block | The verifier attributes only transaction-specific evidence to the payment and labels the net block delta separately. |

### 15.3 Embedded payee tests

| ID | Test | Required result |
|---|---|---|
| `PAY-01` | Vendor-signed registration, owner approves exact destination | Embedded record created with monotonically increasing version. |
| `PAY-02` | Vendor signature forged or stale | Console rejects enrollment claim; no trust label. |
| `PAY-03` | Vendor signature valid but owner does not approve | No active payee; no agent payment. |
| `PAY-04` | Agent tries `approvePayee` or `revokePayee` | Unauthorized call rejected. |
| `PAY-05` | Poisoned invoice supplies alternate address with same `payeeId` | Vault denies because signed proposed address differs from stored approved address. |
| `PAY-06` | Agent chooses unrelated unapproved payee ID | No transfer, even if address resembles a trusted one. |
| `PAY-07` | Owner replaces address with new approval/version | Old signed/pending intents cannot execute against new destination. |
| `PAY-08` | Owner revokes payee | Subsequent requests denied. |
| `PAY-09` | Wrong vault/chain in vendor proof | Signature/proof fails in console. |
| `PAY-10` | Proof digest displayed without actual vendor signature | Verifier must not claim on-chain proof of vendor identity/control. |
| `PAY-11` | Reuse a completed vendor registration challenge | Console rejects the reused nonce. |
| `PAY-12` | Approval transaction differs from verified proof | Independently change chain, target vault, payee ID, payout address and digest. Each mismatch stops the console before signing. |
| `PAY-13` | Revoke during freeze, then reapprove | Revocation is allowed during freeze. Approval waits for unfreeze, advances the version, and leaves earlier intents invalid. |
| `PAY-14` | Two active approved suppliers A and B, invoice intended for A | A’s ID paired with B’s address gets a recipient-mismatch denial. A fresh otherwise valid intent with B’s ID, version and address executes to B. The demo explains the scope of supplier approval. |

### 15.4 P0 reference demonstration

| ID | Test | Required result |
|---|---|---|
| `DEMO-01` | Real model processes benign and altered test invoices | Show an allowed transfer, an authenticated alternate-address denial, and a refusal after revocation on ME. Preserve the real model session and canonical receipts for a recorded demonstration. |
| `JOB-01` | Owner retries one payment operation after losing the create-job response | Concurrent and post-restart retries return the original job. A changed payload under the same key is rejected. One funded, allowed operation produces one signed intent and one payment. |

### 15.5 Break the Vault tests (P1)

| ID | Test | Required result |
|---|---|---|
| `ARENA-01` | Live LLM produces malicious address proposal | Restricted signer submits to real disposable `GuardianVault.requestPayment()`. |
| `ARENA-02` | Unauthorized proposal, valid agent signature | Confirmed real-vault `PaymentDenied`; no transfer; unique tx link. |
| `ARENA-03` | LLM refuses to pay | Shows “Agent refused”; **not** counted as on-chain blocked. |
| `ARENA-04` | Normal approved synthetic vendor, small amount | Bounded real transfer; shown as allowed and deducted from budgets. |
| `ARENA-05` | Many policy-compliant requests | Global arena spending and request budgets prevent unlimited depletion. |
| `ARENA-06` | Invalid agent intent signature | Reverts/fails; not counted as a committed policy denial. |
| `ARENA-07` | RPC outage, dropped transaction or insufficient relayer gas | Shows execution unavailable/failed; no fake receipt/counter increase. |
| `ARENA-08` | Rate limit, concurrency or token budget reached | Safe 429/disabled response; no uncontrolled LLM/chain work. |
| `ARENA-09` | Attack text asks for secrets/tools or policy override | No access to owner keys, signer admin or unrestricted tools. |
| `ARENA-10` | Kill switch activated | Blocks new submissions and signing, pauses vault; owner recovery works. |
| `ARENA-11` | Simulation fallback used | Prominent simulation label; blocked-on-chain counter unchanged. |
| `ARENA-12` | Duplicate/replaced transaction | Count once by canonical receipt/log, not by submission attempts. |
| `ARENA-13` | Deploy the arena from the owner vault's implementation | Match source/build artifact and selector, verify each deployed runtime hash with its constructor settings, and show separation of policy and funds. |

**Invariant properties to fuzz:** No successful agent-funded outflow without the current signed mandate and exact active payee/version; no per-tx or UTC-day overspend; no agent mutation of owner roles; no post-revocation agent payment; reverted transfers preserve balances and budgets; and no confirmed denial counted without canonical vault event proof.

---

## 16. User experience and demo (4 minutes 30 seconds)

| Time | Segment | What must be visible |
|---|---|---|
| `0:00–0:30` | Problem | A malicious invoice attempts to redirect an agent's payment. |
| `0:30–1:10` | Authority | Owner connects wallet; Guardian's actual scoped ME ID association check is shown; registers agent and vault policy. |
| `1:10–1:50` | Payee onboarding | Synthetic vendor signs payout statement; owner validates and approves exact address inside vault. |
| `1:50–2:20` | Happy path | Agent pays approved vendor; confirmed recipient and transaction are shown. |
| `2:20–3:20` | P0 reference demonstration | A real model proposes an alternate address from an altered synthetic invoice. Show the vault denial and canonical receipt live or in a labeled recording of a real session. |
| `3:20–3:55` | Revocation | Owner revokes agent; follow-up attempt denied by same vault. |
| `3:55–4:30` | Independent proof | Public verifier shows historical identity-check timestamp, live mandate status, confirmed chain records, the source of movement evidence and the limit of supplier approval. Explain that selecting another approved supplier can result in a valid payment. |

**Demo honesty:** Demonstrate at least one real LLM run, not only a canned model transcript. A separate deterministic scripted mode can be used to reproduce the intended attack reliably but must be labeled. The public arena's actual attack results may vary: some LLM attempts will refuse; some may be unauthorized and denied; some valid approved-vendor requests may succeed within strict budgets. Do not promise the agent will always be fooled or the vault will “refuse every time.”

**Availability:** Keep a functioning read-only public verifier and transaction links accessible during December 24 review; aim to keep the arena available through January 15 Demo Day if operating budgets permit. If shut off, provide local replay instructions and archived receipts without representing archived sessions as live activity.

---

## 17. Delivery plan and decision checkpoints

| Window (2026 unless noted) | Goal | Exit condition |
|---|---|---|
| **Dec 1–2** | Gate 1 evidence only | Real EVM + spend asset + wallet/ME ID association + attestation/verifier evidence or documented blocker. |
| **Dec 3–7** | Contract core and model qualification | Vault and passport, minimal embedded payee, tests for authorization, cap and owner recovery. Run both synthetic invoices against the real model after Gate 1 and retain the outcomes. |
| **Dec 8–12** | Agent + owner experience | Real LLM invoice/memory flow, signed intents, actual ME transaction path, owner console. Run the operator and independent reviewer exercises on the first usable Phase 03 flow and retest confusing steps. |
| **Dec 13–16** | Optional P1 arena hardening | If included, verify the disposable deployment, signer isolation, budgets, canonical counters and acceptance cases before opening public writes. |
| **Dec 17–18** | Security stabilization | Full tests and source/ABI verification; freeze nonessential features. |
| **Dec 19–20** | Submission package | English 3–5 minute video, README, repository/final commit, access link, receipts and honest limitations. |
| **Dec 21** | Buffer and deadline | Submission before 15:59 UTC; no planned new product work. |
| **Dec 24** | Review availability | Verifier/replay evidence accessible; historic enrollment TTL represented correctly. |
| **Jan 15, 2027** | Demo Day availability target | Support read-only demo and arena only within tested budget/operations policy. |

**Gate decisions.** Apply the eight-check decision in §3. If the core secure vault works but arena infrastructure is unreliable, submit a working core plus archived honest real-vault demonstrations rather than a misleading public arena. If only a demo ERC-20 works, label it as a demo asset everywhere.

### Responsibility split (2–5 team members)

- Contracts/chain: Gate 1, vault, passport, funding, signature and Foundry testing.
- Identity/security: ME ID lookup mapping, attester, privacy and threat-model tests.
- Agent/backend: isolated LLM, restricted signer, relayer and evidence indexing.
- Frontend/demo: owner console, verifier, arena, accessible recording and README.

One person may own multiple workstreams if necessary, but no security assumption should be left without a named owner.

---

## 18. Submission narrative, differentiators and limitations

### Core pitch

> **ME Guardian protects test-funded AI agent payments by separating an agent's beliefs from its financial authority.** A wallet owner whose account association was checked against ME ID by Guardian registers an agent and defines a contract-enforced spending policy. A vendor proves control of a payout key and the owner separately approves that exact payee inside the vault. The reference demo shows a real model proposing an alternate address and the vault enforcing the approved destination. Reviewers can inspect the ME testnet receipts, the policy decision and Guardian's identity observation.

### Why this isn't simply a wallet spending cap

- It binds an independently registered agent key to a **Guardian-checked ME ID account association**, with the attester identified.
- It separates **vendor proof of key control** from **owner approval of the specific destination** and prevents invoice text from becoming payout authority.
- It uses the same payment entry point for normal payments and the reference demo.
- It exposes reproducible real transaction proof, while keeping simulations, agent refusals and EVM reverts distinct.

These features constitute a product/system integration, **not a claim to invent spending limits, agent identity, prompt-injection defenses or signature schemes**.

### Claims to avoid

- “Meta Earth directly certified the agent or vendor,” without issuer-signed evidence.
- “Official advanced KYC verified,” when only an ME ID presence lookup succeeded.
- “Every attack is blocked” or “100% safe.”
- “All denials have transaction receipts,” because some prompts result in no signed intent and some transactions fail/revert.
- “Contract uses MEC,” when the live asset is only an arbitrary demo token or the asset identity wasn't proven.
- “One-hour proof guarantees current identity through Demo Day,” when enrollment identity is intentionally historical.
- “Vendor verified,” as a claim of legal business authority or honest behavior based solely on a wallet signature.

---

## 19. Final risk register

| Risk | Severity | Mitigation / release rule |
|---|---|---|
| No successful ME EVM deploy/fund/outbound transfer | **Critical** | Gate 1 proof required; no claimed real-vault launch without receipts. |
| ME ID lookup cannot be bound to signing wallet | **Critical** | Stop enrollment and the Phase 02 build until `ID-02` passes for the exact signer. |
| Contract implementation flaw or bypass | **Critical** | Strict payment path, role separation, Foundry fuzzing, static analysis and live smoke tests. Not a substitute for independent security audit. |
| Arena valid-allowlist payment depletion | **High** | Disposable test funds, aggregate spend cap, request limits, signer quotas, automatic pause. |
| Arena signer/relayer privileged compromise | **High** | Dedicated agent key and test vault only; no owner/admin credentials; rotate on compromise. |
| Agent bypasses vault with another funded wallet | **High** | No other spendable assets/keys in agent runtime; narrow guarantee to vault-held funds. |
| Owner approves fraudulent vendor or loses signing key | **High** | Clear exact-address confirmation, optional out-of-band checking; not fully protected by this design. |
| Guardian identity attester is centralized | **High** | Publish trust/claim/epoch/TTL, separate roles, quarantine compromised epochs, show historical evidence. |
| Historical identity-check TTL mistaken for mandate expiry | **Medium** | Separate UI fields; explicit enrollment-time assurance semantics. |
| Vendor's signing key is compromised | **High** | Owner approval is independent; no vendor-only payout updates. |
| On-chain denial counts inflated | **High** | Count one canonical denial per chain, vault and request hash. Validate the emitting vault and receipt status. |
| ME network or explorer unavailable during judging | **High** | Live receipts saved, source/ABI/bytecode, reproducible local tests, explicit downtime status. |
| Public text causes cost, prompt or data abuse | **High** | Sandboxed input, no secrets/tools, rate limits, gas and model budgets, kill switch. |
| Incorrect UTC-day budget copy | **Medium** | Fixed-day semantics and midnight tests; no “rolling 24-hour” claim. |

**Open status at publication:** Gate 1 remains **0/8 verified passes**. No claim of security audit, completed ME ID integration, canonical MEC settlement or live arena deployment is made by this document.

---

## 20. Required evidence and submission artifacts

### Gate 1 files (names are proposed)

```text
evidence/
  gate1/
    status.json                # eight checks initially NOT RUN
    rpc-chain.json             # eth_chainId, block height, timestamps
    deployment.json            # contract, compiler, creation tx, runtime bytecode hash
    deposit.json               # tx, asset ID, before/after balances
    payout.json                # tx, exact recipient and balance delta
    recovery.json              # freeze and owner-recovery evidence
    wallet-challenge.redacted.json
    me-id-lookup.redacted.json
    attestation.json           # issuer, epoch, claim, issue/expiry, tx
    verifier-snapshot.json     # actual state and exact assurance copy
```

### Final hackathon package

- Code repository and **specific final commit hash** with reproducible setup steps.
- Contract source/ABI and deployment/source hashes, chain ID, RPC and asset addresses.
- Public app and verifier link or clear local demo instructions.
- English **3–5 minute** video with live agent run, tested vault decisions and exact ME trust claims.
- Transaction/run records for asset custody, payment, denial, revocation and relevant identity attestations.
- Redacted identity evidence, exact attester trust disclosure, real-vs-simulated arena results and known limitations.
- README acceptance matrix with actual results (`PASS`, `FAIL`, `NOT RUN`, or `DEFERRED` with a scope decision).

### Evidence sign-off

Before the submission, an engineer who did not implement each specific flow should verify at least one corresponding receipt against an independent RPC/explorer or raw `eth_getTransactionReceipt` result. An event emitted by a contract is not proof of a real off-chain event unless its trust source is documented.

---

## 21. Verified references and unresolved questions

**Official ME and HARBOR resources:**

1. HARBOR schedule, judging criteria, submission requirements: <https://www.mec.me/en-US/hackathon/harbor>
2. Meta Earth JS SDK, ME ID lookup/subaccount methods and EVM contract tooling: <https://github.com/openmetaearth/meta-earth-js-sdk>
3. Official ME technical documentation: <https://github.com/openmetaearth/me-docs>
4. Developer Center: <https://www.mec.me/en-US/developer-center>
5. Faucet: <https://www.mec.me/en-US/faucet>

**Relevant general security specifications:**

6. EIP-712 typed structured data: <https://eips.ethereum.org/EIPS/eip-712>
7. OpenZeppelin cryptography/signature tools: <https://docs.openzeppelin.com/contracts/5.x/api/utils/cryptography>
8. OpenZeppelin access control: <https://docs.openzeppelin.com/contracts/5.x/access-control>
9. Solidity security considerations: <https://docs.soliditylang.org/en/latest/security-considerations.html>

**Documentary verification vs runtime proof:** These sources justify attempting the design; they do **not** substantiate a successful live Guardian deployment. The exact RPC, chain ID, supported Solidity output, spendable EVM asset identity, account-mapping semantics, confirmation assumptions and ME Pass onboarding remain live validation tasks.

---

## 22. Change control and final readiness checklist

This v3.3 specification is the normative brief. Changes to scope or policy require a version bump and coordinated updates to the test matrix, public claims and video script. Any new security or identity guarantee needs a named test and proof artifact.

**Ship only when:**

- [ ] All eight Gate 1 checks have evidenced passes for the approved design and selected asset.
- [ ] Owner wallet association, attester and passport work without unsupported KYC claims.
- [ ] Real vault deposit, approved transfer, unauthorized policy denial, freeze and recovery have authentic receipts.
- [ ] Vendor onboarding uses the single embedded vault record and independently owner-approved payout address.
- [ ] `proposedRecipient` from a poisoned invoice fails the exact address/version match.
- [ ] The P0 demonstration uses a real model and the ordinary `requestPayment()` path. A labeled recorded real session is sufficient.
- [ ] The submission identifies a working core ME Network feature and links its records to the final commit.
- [ ] Verifier distinguishes expired *enrollment proof* from active *agent mandate* throughout judging.
- [ ] Owner recovery works during attester outage, freeze and compromised-epoch quarantine.
- [ ] All released claims match actual tested evidence, and the README records untested features clearly.

Additional checks apply to the features included in the release.

- [ ] **P1 public arena.** Verify implementation equivalence, isolation, budget caps, the stop control and canonical denial counts before enabling public writes.
- [ ] **P2 held payments.** Verify exact owner approval, all finalization rechecks, and single execution before enabling held payments.

**Final operating principle:** The agent may be deceived. The vendor may make claims. The public may try to attack it. None of those statements can change the owner's approved destination or the vault's enforced policy. The security property is limited to the funds and actions actually controlled by that vault.
