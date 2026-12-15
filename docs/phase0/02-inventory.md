# Phase 0 inventory: single-owner and single-vault assumptions

Taken from the `phase-0a-d1` code after the D1 migration. "Fix" names the
Phase 2 or Phase 3 change. The arena keeps its own single-owner deployment
(plan decision), so its uses are listed only to mark them out of scope.

## 1. `GUARDIAN_EXPECTED_OWNER` (owner allowlist of one)

| Where | What it does | Fix |
| --- | --- | --- |
| `web/app/api/owner/claims/route.js:64` | Session address must equal the expected owner | Look up the session wallet's vault membership (`03`, table `tenant_vaults`) |
| `web/app/api/owner/enrollments/route.js:41`, `enrollments/activate/route.js:49` | Same check before enrollment | Same membership lookup, scoped to the requested vault |
| `web/app/api/owner/payment-config/route.js:34` | Same check | Same |
| `web/app/api/owner/vault/route.js:48` | Picks the owner whose vault is shown | The session wallet selects its own vaults |
| `web/app/api/owner/transactions/route.js:34` | Gate queue route (local only) | Stays an operator tool; scope it by session wallet |
| `web/server/payments/cloudflare-owner-route.mjs:108` | Payment authorization | Membership lookup, then a per-request vault (`03`) |
| `web/server/payments/job-route-auth.mjs:79` | Jobs authorization | Same |
| `web/server/vendor/cloudflare-route.mjs:16` | Supplier proof authorization | Same |
| `web/cloudflare/payment-jobs-worker.mjs:17,24`, `web/server/payments/cloudflare-worker-context.mjs:9,35` | Workers refuse requests for any other owner | Workers take owner and vault from the operation record written by the authorized route, never from env |
| `web/server/local-hosts.mjs:25,38,58,100` | Local hosts require it, and check that role keys differ from the owner | Keep only the "differs from any registered owner" safety check; drop the owner requirement |
| `web/scripts/lib/deploy.mjs:46`, `identity-checks.mjs:20`, `live-checks.mjs:172`, `gate1.mjs:66` | Operator gate scripts for the legacy owner | Out of scope: legacy operator tooling |
| `scripts/prepare-cloudflare-*.mjs` | Release configuration | Drop it from the multi-user release config; keep it for the arena |
| `web/app/api/arena/**`, `web/cloudflare/arena-*` | Arena owner | Out of scope (arena isolation) |

## 2. One deployment manifest (`GUARDIAN_DEPLOYMENT_JSON` / `deployments/<profile>.json`)

`deploymentFromEnvironment` returns one `vault`, and these consumers use it as
the trusted vault:

- the payment route and Workers (`cloudflare-owner-route.mjs`, `cloudflare-signer.mjs`, `cloudflare-relayer.mjs`, `cloudflare-worker-context.mjs`, `payment-jobs-worker.mjs`);
- the owner routes (`claims`, `enrollments`, `enrollments/activate`, `payment-config`, `vault`);
- jobs authorization (`job-route-auth.mjs`);
- vendor proofs (`vendor/cloudflare-route.mjs`);
- verification (`verification/receipt.mjs`, `verification/runtime.mjs`).

The signer uses it as the EIP-712 `verifyingContract`.

**Fix:** split the manifest into a platform manifest and per-vault records.

- The platform manifest is static: chain, the approved registry sets, the factory address and hash, and the vault creation-code hash.
- Per-vault records live in `tenant_vaults` and are derived from factory events.
- Every operation stores its `vault_address`.
- The signer and relayer read the vault from the operation record and check it again against chain state before signing.
- The legacy vault stays as an explicit legacy entry.

## 3. Active agent (`active_agent_id`, `GUARDIAN_AGENT_ID`)

| Where | Use |
| --- | --- |
| `web/server/owner-state.mjs` (`ownerAgentId`, `saveOwnerAgentId`) | Reads and writes one agent per owner in `guardian_owner_settings` |
| `web/app/api/owner/enrollments/activate/route.js`, `web/app/api/owner/vault/route.js` | Set and show it |
| `web/server/payments/cloudflare-owner-route.mjs`, `cloudflare-signer.mjs` | Choose and check the agent for the intent |
| `web/server/verification/runtime.mjs` | Verifier default mandate |
| `scripts/prepare-cloudflare-*.mjs`, `web/server/local-hosts.mjs` | Release config and the local signer host |

**Fix:** a per-vault `vault_agents` record (`03`), with the agent ID chosen per
vault. `GUARDIAN_AGENT_ID` remains only as the legacy owner's fallback until
migration.

## 4. Signer and relayer key configuration

| Variable | Where | Multi-user meaning |
| --- | --- | --- |
| `GUARDIAN_AGENT_PRIVATE_KEY` | `cloudflare-signer.mjs`, `local-hosts.mjs` | Legacy owner only. New tenants sign with their own external signer (D2), so the hosted signer never signs for them |
| `GUARDIAN_AGENT_SIGNER_ADDRESS` | `claims/route.js` | Becomes the enrolled signer from the vault's mandate |
| `GUARDIAN_RELAYER_PRIVATE_KEY`, `GUARDIAN_EXPECTED_RELAYER_ADDRESS` | `cloudflare-relayer.mjs`, `local-hosts.mjs` | Stays: one shared relayer (D4) |
| `GUARDIAN_ISSUER_PRIVATE_KEY` | `claims/route.js` | Moves into the isolated identity Worker (Phase 2). The web app holds no issuer key |

## 5. Tables keyed by owner only, or by nothing tenant-specific

From the migrations (`web/migrations`, `web/migrations-jobs`, `web/migrations-operator`):

| Table | Current key | Tenant gap |
| --- | --- | --- |
| `owner_sessions` | `token_hash` | None: a session belongs to a wallet, and vault access is a separate lookup |
| `owner_challenges` | `id` | None |
| `identity_observations` | none (`address` column) | Per wallet, which is correct; needs an index on `address` |
| `identity_requests` | none | One global rate bucket; needs a per-wallet key (`03`) |
| `payment_operations` | `(operation_id, owner_address)` | No `chain_id`, `vault_address` or `agent_id` |
| `payment_operation_transactions` | `(owner_address, operation_id, tx_hash)` | Follows `payment_operations` |
| `payment_relayer_state` | `relayer_address` | Shared by design (D4); add per-tenant gas accounting |
| `guardian_owner_settings` | `(owner_address, setting_key)` | Owner-wide `active_agent_id`; replaced by `vault_agents` |
| `vendor_proof_challenges` | `challenge_id` (has owner, vault, chain) | Already scoped |
| `vendor_registration_proofs` | `proof_digest` (has owner) | No vault or chain; take them from the linked challenge |
| `payment_jobs` (jobs DB) | `job_id`, unique on `(owner, chain, vault, operation_id)` | Already scoped |
| `gate_transactions`, `gate_private_state` | Operator tooling | Out of scope (legacy operator scripts) |
| `guardian_arena_*` | Arena singleton | Out of scope (arena isolation) |
