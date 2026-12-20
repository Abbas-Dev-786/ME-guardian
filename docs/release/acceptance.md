# Release acceptance: first multi-user release

The release acceptance checklist for the first multi-user release, checked on
2026-12-17 against `main` (`05df77f`) and the deployments on chain 400 (Meta Earth Hub
testnet, test MEC only). The planning document it came from was removed. The checklist and
its results are kept here.

## Status

The results below were recorded on 2026-12-17. Later changes, none of which has a new acceptance record:

- 2026-12-18: the verifier reads the chain in the visitor's browser when the Worker read fails, and release hardening (arena issuer key in its own Worker, IPv6 rate-limit grouping, security headers, stricter MCP intent checks, audit gate in CI).
- 2026-12-19: invoice upload (text PDFs, scans and photos with in-browser OCR), a redesign of the owner console into four tabs, and removal of the old per-phase documents, scripts and evidence summaries.

The unit tests for these changes pass (`npm test`, 189 tests on 2026-12-19). No live chain-400 run was recorded for them, and the items below were not re-checked after 2026-12-17. References below to removed files (`evidence/phases/`, the legacy importer) are history. Read item 13 with that in mind.

| Status | Meaning |
| --- | --- |
| **Met** | Code, tests and live chain-400 evidence support the item. |
| **Met, accepted exception** | Met except for a recorded, owner-accepted deviation. |
| **Open** | Something only the project owner can provide is missing. |

Deployments: production `https://guardian-verifier.abbasbhp787.workers.dev`, staging
`https://guardian-verifier-staging.abbasbhp787.workers.dev`. Version IDs are in
[`../deployment.md`](../deployment.md#release-history).

## Summary

| # | Item | Status |
| --- | --- | --- |
| 1 | Two or more owners onboard without env-var changes | Met (test owners); real beta participants open |
| 2 | Owners discover and manage their own vault; owner writes checked on chain | Met |
| 3 | Identity registry `admin()` is a verified 2-of-3 multisig | Met, accepted exception (D6: single admin key) |
| 4 | No cross-tenant reads or writes through any API or worker | Met |
| 5 | Every agent enrolled per vault; requests bound to chain, vault, owner, agent, nonce, destination, amount, policy | Met |
| 6 | Owner UI and verifier list all active mandates and mark the app-selected one | Met |
| 7 | Arena isolated; isolation tests pass | Met |
| 8 | Identity lookups budgeted per tenant; relayer gas bounded; shared-lane blocking bounded | Met |
| 9 | Signing keys outside prompts and general storage; revocation and rotation operable | Met, with one operator action open |
| 10 | Freeze and owner recovery work independently per vault | Met |
| 11 | Verifier shows authentic decision-time evidence and no private data | Met |
| 12 | Two-tenant runs cover allowed, denial, wrong vault, revoked agent, outage, retry, freeze, recovery | Met |
| 13 | No `node:sqlite` outside the read-only legacy importer; D1 everywhere | Met (the importer has since been removed) |
| 14 | Bytecode, assets, costs, rate limits, retention and ownership documented | Met, except named owners (open) |

No production-funds claim is made. No customer funds before an independent contract and operational review.

## Items

### 1. Two or more owners onboard without changing server environment variables

- Two test owners, each with their own wallet and ME ID, created vaults through the
  factory, enrolled their own agents, set limits, approved suppliers, funded the vaults
  and paid, with no env-var or config change between them:
  `evidence/phase2/staging-two-owner.json` (15 of 15),
  `evidence/phase4/staging-live-payments.json` (5 of 5).
- Production uses the same multi-tenant config (`GUARDIAN_PLATFORM_JSON`, no pinned
  owner): `evidence/phase4/production-smoke.json`.
- **Open:** a beta with real participants. No participant logs are recorded.

### 2. Owners discover and manage their own vault; owner-only writes checked on chain

- Vault access resolves the vault from the session wallet plus an on-chain `owner()`
  check (`web/server/vaults/access.mjs`). Tests: `tests/integration/vault-access.test.mjs`,
  `tenant-vaults.test.mjs`.
- Owner-only vault functions revert for agent and relayer keys
  (`tests/integration/tenant-agents.test.mjs`, scenario 8).
- Live: each test wallet lists only its own vault on staging and production.

### 3. Identity registry `admin()` is the verified 2-of-3 multisig

- **Not met as written.** Decision D6 ([`../design/decisions.md`](../design/decisions.md)) replaced the
  multisig with one dedicated admin key, `0x413f530F6f5b4c0cB10f460F2Cb2D71dea5CEac8`,
  with the risk accepted by the owner.
- Verified on chain 2026-12-17 (`evidence/release/platform-claims.json`, 15 of 15): the
  set-1 registry `admin()` is that key; it differs from the issuer; the issuer is
  registered and its epoch is not quarantined.
- Consequence, stated wherever claims are made: losing the key ends issuer rotation on
  set-1; stealing it allows forged claims and mass quarantine, not theft of vault funds.

### 4. Tenant A cannot read or alter tenant B's data through any API or worker

- Tests on local D1 and Anvil: `tests/integration/tenant-isolation.test.mjs` (sessions,
  settings, signatures, receipts), `tests/tenant-jobs.test.mjs` and
  `tests/job-route-auth.test.mjs` (proposal jobs, which hold the invoice-derived
  proposals: another owner or another vault finds nothing and cannot attach a payment),
  `tenant-agents.test.mjs`, and `agent-api-v1.test.mjs` (agent credentials, and agent
  proposals visible only to the creating agent).
- Independent clean-context review of tenant boundaries (2026-12-16) found no
  cross-tenant path; its findings on shared resources were fixed (see [`../threat-model.md`](../threat-model.md#reviews)).
- Live: cross-vault requests refused on staging and production (403 or 404) in every
  smoke run, including the separately written agent (`evidence/phase5/independent-agent/report.json`).

### 5. Agents enrolled per vault; payment requests fully bound

- Mandates come from the passport registry per vault; the app accepts one active mandate
  per vault (`web/server/vaults/mandates.mjs`).
- The EIP-712 `PaymentIntent` binds chain ID and vault (domain), agent ID and signer,
  asset, payee ID and version, recipient, amount, nonce, deadline, policy version and
  purpose hash (`web/shared/typed-data.mjs`). The vault checks it on chain.
- Agent API v1 adds credentials bound to chain, vault, owner, agent and signer
  (`web/server/agents/credentials.mjs`).

### 6. Owner UI and verifier list all active mandates and mark the app-selected one

- Owner page: **Agent mandates** lists every mandate on chain, its state and "used by
  Guardian" for the selected one, with a warning when more than one is active.
- Public verifier: `GET /api/verify/vaults/{vault}/mandates` lists every on-chain mandate
  with `activeCount`, `multipleActive` and `complete`. On 2026-12-17 it gained
  `selectedByGuardian` per mandate and `selectedAgentId`
  (`web/server/verification/vault-mandates.mjs`); before that it hid the selection. The
  owner's agent names stay private.
- The verifier also returns `truncated` (more open mandates than the 50 listed) and
  `activeCountIsLowerBound` (true while `complete` is false). Payments and enrollment fail
  closed for a vault whose list is truncated or incomplete, and the owner page reports it
  as blocked (`blockedReason`). Revoked or expired mandates confirmed at `confirmations`
  depth are cached as final and leave the bounded read (`tests/mandate-truncation.test.mjs`,
  `tests/mandate-final-state.test.mjs`).
- Deployed to staging (app `1fe9488e…`): vault B's list shows the revoked agent 2 and the
  replacement agent 3, active and `selectedByGuardian: true`, with no owner labels.
- Deployed to production with the owner's approval (app `9badb598…`, 2026-12-17): vault A's
  list marks agent 1 `selectedByGuardian: true`; the production checks (`evidence/phase4/production-smoke.json`) still pass
  12 of 12.

### 7. The arena stays isolated and its isolation tests pass

- `tests/arena-isolation.test.mjs` passes (2 of 2, 2026-12-17). The arena uses its own
  signer, relayer, keys and tokens ([`../deployment.md`](../deployment.md#arena-closed)).

### 8. Budgets and the shared relayer lane

- ME ID lookups: 6 per wallet per minute, 20 per wallet per day, 2,000 per day for the
  platform (`web/server/identity/lookup-budget.mjs`).
- Relayer gas: 3e10 wei per vault and 1e12 wei for the platform per UTC day
  (`web/server/payments/tenant-gas.mjs`).
- Shared lane: one unconfirmed relayer transaction at a time. A stuck transaction is
  cancelled at its deadline plus 120 seconds by `guardian-ops` every 5 minutes, so the
  blocking window is at most about 12 minutes (`web/server/payments/relayer-cancel.mjs`,
  `tests/relayer-cancel.test.mjs`, `tests/integration/relayer-cancel.test.mjs`,
  `tenant-agents.test.mjs` scenario 10).
  `guardian-ops` was seen running `cancelStuck` successfully in production and staging.

### 9. Signing keys outside prompts and general storage; revocation and rotation

- Agent keys stay with the user (D2); Guardian never receives them. The local MCP server
  signs on the user's machine.
- The issuer, relayer and hosted legacy signer keys are Cloudflare secrets on their own
  Workers only. The issuer key was moved off the app on 2026-12-17
  ([`../deployment.md`](../deployment.md#release-history)).
- The model prompt contains only the invoice text, target supplier ID and currency label
  (`web/services/model/propose.mjs`).
- Operable revocation and rotation, live on chain 400:
  - agent key replacement in one transaction, old key and credential stopped, new key
    paying (`evidence/release/staging-drills.json`);
  - agent credential revoke and rotate on production (`evidence/phase5/production-smoke.json`);
  - service tokens: relayer and jobs tokens replaced in production on 2026-12-17, with
    `guardian-ops` succeeding afterwards ([`../deployment.md`](../deployment.md#release-history));
  - issuer and admin procedures: [`../operations/key-rotation-runbook.md`](../operations/key-rotation-runbook.md).
- **Open (operator action, as of 2026-12-17, not re-checked):** the operator workstation still holds copies of the issuer
  key in `.guardian/identity.sqlite` (legacy local state, outside the repository) and as
  `GUARDIAN_ISSUER_PRIVATE_KEY` in the root `.env`. The local app already strips that
  variable at startup (`web/server/local-runtime.mjs`), and only the local `identity`
  role (`.guardian/identity.env`) needs it. Remove it from `.env`, move the other copy to
  offline storage and delete it; the production copy is the identity Worker secret.
- The arena issuer key moved off the app to the private `guardian-arena-identity` Worker
  (`web/cloudflare/arena-identity-worker.mjs`). The Worker signs only for the configured arena
  owner and the arena identity registry, after checking the observation's age against chain
  time and the registered issuer on chain. `tests/arena-identity-worker.test.mjs` checks that
  no `web/app` file reads an issuer private key.

### 10. Freeze and owner recovery per vault

- Live on staging (`evidence/release/staging-drills.json`, 12 of 12): owner B froze
  vault B; B's agent could not pay and no funds moved; vault A paid normally at the same
  time; owner B recovered 0.0001 MEC while frozen; after unfreezing, B's agent paid again.
- Tests: `tenant-agents.test.mjs` scenarios 5 and 8.

### 11. Verifier evidence is authentic and private

- `GET /api/verify/decisions/{txHash}` reads the decision, intent, payee record and funds
  movement from the chain, and accepts only vaults from an approved factory or the legacy
  vault (`web/server/verification/receipt.mjs`).
- Smoke runs confirm executed and denied payments read back correctly and that a vault
  from no approved factory is refused. Responses carry no invoice text, identity evidence
  or signatures.

### 12. Two-tenant integration coverage

| Case | Where |
| --- | --- |
| Allowed payment | `tenant-agents.test.mjs` 1; `agent-api-v1.test.mjs` 1 |
| Policy denial | `tenant-agents.test.mjs` 4; `agent-api-v1.test.mjs` 4 |
| Wrong vault | `tenant-agents.test.mjs` 3; `agent-api-v1.test.mjs` 2 |
| Revoked agent | `tenant-agents.test.mjs` 7; `agent-api-v1.test.mjs` 7 |
| Service outage | `agent-api-v1.test.mjs` 6 (relayer down for both tenants: 503, nothing sent, reads keep working, each payment completes once on retry, added 2026-12-17); `tenant-agents.test.mjs` stop switch |
| Duplicate and retry | `tenant-agents.test.mjs` 2; `agent-api-v1.test.mjs` 6 |
| Freeze | `tenant-agents.test.mjs` 5 |
| Recovery | `tenant-agents.test.mjs` 7 and 8 |

Live counterparts: `evidence/phase4/staging-live-payments.json`,
`evidence/release/staging-drills.json`, `evidence/phase5/independent-agent/report.json`.

### 13. D1 only

- `node:sqlite` no longer appears in the repository (checked 2026-12-19). The legacy importer
  that used it was removed. Tenant-isolation tests run against local D1 (`tests/helpers/d1.mjs`).
- The operator's private scripts under `.guardian/` (not in the repository) read the
  legacy `.guardian/identity.sqlite` for the issuer key; see item 9.

### 14. Documentation before any production-funds claim

| Topic | Where |
| --- | --- |
| Deployment bytecode | `deployments/platform-live-me.json`; verified on chain in `evidence/release/platform-claims.json` |
| Supported assets | Native MEC on chain 400 only (D7). ERC-20 vaults and other chains are out of scope. |
| Costs | Below |
| Rate limits | [`../agent-api.md`](../agent-api.md) (Errors), [`../architecture.md`](../architecture.md), and the limits table in [`../deployment.md`](../deployment.md) |
| Data retention | [`../data-model.md`](../data-model.md), [`../owner-guide.md`](../owner-guide.md), `web/server/retention.mjs` (agent credentials 90 days after revocation or expiry; proposal links 120 days) |
| Operational ownership | **Open:** the roles are listed in [`../operations/incident-runbook.md`](../operations/incident-runbook.md); no people are named |

Measured costs on chain 400 (gas price 7 wei, 2026-12-17):

| Action | Gas used | Fee in MEC | Transaction |
| --- | --- | --- | --- |
| Create a vault | 4,735,632 | 0.000000000033 | `0x53bab57c…1df6f` |
| Enroll an agent | 407,025 | 0.0000000000028 | `0x29356c16…efc4a7` |
| Replace an agent | 417,975 | 0.0000000000029 | `0x92a828d0…19aa31` |
| Relayed payment (executed or denied) | 150,000 | 0.00000000000105 | `0xb54dc586…c9718` |
| Freeze | 28,785 | 0.0000000000002 | `0xbc5cb2a4…ad334a` |
| Recover | 36,813 | 0.00000000000026 | `0xc6504b2a…defb2` |

The owner pays for vault, enrollment, freeze and recovery transactions; the platform
relayer pays for payments and charges them to the vault's gas budget.

## Cutover sequence

The sequence for changes that touch production data, as followed for the multi-user and agent API releases:

| Step | What was done |
| --- | --- |
| 1. Reconcile and pause | Not needed: every migration was additive and old code kept working. |
| 2. Export D1 offline | Replaced by D1 Time Travel restore points before each migration batch (bookmarks in [`../deployment.md`](../deployment.md#release-history)). **Recommendation:** also take a `wrangler d1 export` of `guardian-identity` and `guardian-jobs` and store it offline; it contains private identity evidence, so it must not go into the repository. |
| 3. Staging first | Every migration ran on staging, with the suite and live payment scenarios, before production. |
| 4. Additive migrations | 0013 to 0023, all additive. |
| 5. Deploy and check | Workers then app (see [`../deployment.md`](../deployment.md)); health checks, a synthetic payment and a verifier lookup in each production smoke run. |
| 6. Rollback | Previous Worker versions remain deployable; schema changes are additive. |
| 7. Re-enable and compare | Payments were never paused. |

## What only the project owner can close

1. Run the beta with real participants and record their logs (item 1).
2. Name the people for each operational role (item 14).
3. Move the issuer key copy in `.guardian/identity.sqlite` to offline storage (item 9).
4. Optionally, take and store offline D1 exports (cutover step 2).
