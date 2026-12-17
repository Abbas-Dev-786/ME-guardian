# Phase 2: tenant-safe identity and data model

Status: built, tested and deployed. Staging and production were rolled out on
2026-12-16 and 2026-12-17; see `rollout.md` for each step.

## How a request finds its vault

A wallet session proves only that a browser controls one wallet. Every owner
route then resolves the vault in `web/server/vaults/access.mjs`
(`authorizeVaultAccess`):

1. Read the session wallet from `owner_sessions`.
2. Look up the wallet's vaults in `tenant_vaults`. If it has none, or names one we
   have not stored, look for new ones from factory events (a bounded scan, at most
   once every 20 seconds). The legacy vault is registered after an exact bytecode check.
3. A request may name one of its own vaults with the `x-guardian-vault` header or a
   `vault` query parameter (a few routes also accept it in the body). One vault needs
   no name; several need one (`400 Choose a vault`). The request never names an owner.
4. Verify the vault on chain with `verifyTenantVault`: pinned factory, factory code
   hash, owner, registry set, asset. The vault owner must equal the session wallet.

Wallets with no vault, and wallets naming someone else's vault, get `403` with the
same message, so a vault's existence is not revealed.

`GUARDIAN_EXPECTED_OWNER` no longer decides access on any owner route. A Worker that
still has it set (the arena) stays pinned to that one owner and vault. Leaving it unset
makes the Worker multi-tenant.

## What changed

| Area | Change |
| --- | --- |
| Owner routes | `claims`, `enrollments`, `enrollments/activate`, `payment-config`, `vault`, `payment-operations`, `payment-jobs`, `payment-jobs/[jobId]` and the supplier proof routes use vault access. New `GET /api/owner/vaults` lists the wallet's own vaults. |
| Agents | `vault_agents` (migration 0014) holds the selected agent per vault. The database allows one selected row per vault. Only the legacy vault falls back to the old owner-wide setting. |
| Payment operations | Migration 0015 adds `chain_id`, `vault_address`, `agent_id` and `gas_reserved_wei`. New rows are written with their vault. The daily cap is per vault. A reused operation ID for another vault is refused (`409`). Rows without a vault belong to the legacy vault. |
| Signer and relayer | Each operation's vault is read from its row and verified on chain before signing or relaying. The hosted signer refuses any vault except the legacy one, because tenants sign with their own external signer (D2). |
| Relayer budget | `tenant_gas_ledger` (migration 0016): a per-vault daily limit (default 3e10 wei) and a shared daily limit (default 1e12 wei), taken before a nonce is reserved. Set with `GUARDIAN_RELAYER_TENANT_DAILY_WEI` and `GUARDIAN_RELAYER_GLOBAL_DAILY_WEI`. |
| Jobs | The jobs Worker keeps every row scoped to `(owner, chain, vault)`. It has no RPC by design, so the app route verifies vault access and the Worker enforces the scope. |
| Claim signing | Moved to the identity Worker (`POST /claim`). The Worker checks on chain that the wallet owns an approved vault, runs the ME ID lookup itself and signs. The web app holds no issuer key. A local `identity` role (`npm run guardian:identity`, `.guardian/identity.env`) holds the key locally. |
| ME ID lookups | The global bucket is raised to 120 per minute and each wallet gets 6 per minute (`identity_lookup_budget`), so one wallet cannot use up the shared limit. |
| Verifier | `GET /api/verify/decisions/{txHash}` reads the vault from the transaction and proves it against the approved factories. A call to any other contract returns `invalid`. `GET /api/verify/mandates/{agentId}?vault=0x…` accepts a vault and returns the mandate's owner and vault. An unrecognised vault gets `404`. |
| Release config | `scripts/prepare-cloudflare-release.mjs` builds a multi-tenant release when the public config has `GUARDIAN_PLATFORM_JSON`: no pinned owner, platform manifest on the app and Workers, signing variables on the identity Worker. |

## Tests

| File | Covers |
| --- | --- |
| `tests/integration/vault-access.test.mjs` | Each wallet reaches only its own vaults; no session, expired session, forged owner row, several vaults. |
| `tests/integration/claim-signer.test.mjs` | Claims only for a wallet that owns an approved vault; the registry accepts the claim; tampered evidence refused; the Worker needs its token and has no key to leak. |
| `tests/integration/tenant-isolation.test.mjs` | Two tenants on one deployment: vault lists, per-vault agents, per-vault caps, gas budgets, identity budget, mandate readback with owner and vault, decision resolution, look-alike and direct vaults refused, Worker context checks. |
| `tests/tenant-jobs.test.mjs` | Jobs scoped to owner and vault; pinned jobs deployment unchanged. |
| `tests/cloudflare-vendor.test.mjs` | A wallet without the vault cannot start or finish a supplier proof. |
| `tests/job-route-auth.test.mjs` | Foreign sessions and foreign vaults are refused. |
| `tests/arena-isolation.test.mjs` | Unchanged and passing. |

## Completed after the first Phase 2 pass

| Item | Where |
| --- | --- |
| Vault picker | `web/app/owner/vault-picker.jsx` lists the wallet's vaults (`GET /api/owner/vaults`). One vault is chosen automatically; several show a select. Every vault-scoped call sends the choice as `x-guardian-vault` (`web/app/owner/selected-vault.mjs`), and each console remounts when the vault changes. |
| Gas settlement | Migration 0017. When an operation's transaction is final, its reservation is replaced by `gasUsed × effectiveGasPrice`, once (`settleTenantGas`). Budgets count reserved plus spent. |
| Backfill | `web/scripts/backfill-operation-scope.mjs` prints the one-off SQL that gives old operations the legacy vault; `backfillOperationScope` runs it through D1. |
| Issuer registration | `web/scripts/register-issuer.mjs` registers the issuer on a registry set, after checking that the key is the registry admin. Dry run by default. |
| Issuer key out of the app | The local app environment drops `GUARDIAN_ISSUER_PRIVATE_KEY`; only the identity role keeps it. |
| Rollout | `docs/phase2/rollout.md`: the ordered Cloudflare steps and their checks. |

## Not done

- The rollout in `rollout.md` is done; the two-owner staging check is in
  `evidence/phase2/staging-two-owner.json`.
- Per-agent signing, one-active-agent checks and payment routing are Phase 3.
- A scheduled indexer Worker. Access finds new vaults on demand; a cron is an optimisation.