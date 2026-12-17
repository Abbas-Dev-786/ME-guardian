# Phase 1: vault factory and discovery

Status: built, tested, and deployed to chain 400 on 2026-12-16 (see "Live deployment"
below). The multisig was dropped on 2026-12-16 and a single dedicated admin key was
accepted (D6).

## What exists

| Piece | File |
| --- | --- |
| Factory contract | `contracts/src/GuardianVaultFactory.sol` |
| Factory tests (Foundry) | `contracts/test/GuardianVaultFactory.t.sol` |
| ABI and build hashes | `web/shared/abi/GuardianVaultFactory.json`, `build.json` |
| Platform manifest parser, factory and vault checks | `web/server/vaults/platform.mjs` |
| Event indexer, legacy registration | `web/server/vaults/indexer.mjs` |
| Tables `tenant_vaults`, `chain_cursors` | `web/migrations/0013_tenant_vaults.sql` |
| Verifier accepts `?vault=0x…` | `web/app/api/verify/mandates/[agentId]/route.js`, `web/server/verification/runtime.mjs` |
| Local registry-set deploy (chain 31337 only) | `web/scripts/deploy-registry-set.mjs` |
| Anvil integration test | `tests/integration/tenant-vaults.test.mjs` |

## Factory trust rules

- Anyone can call `createVault`. The vault owner is always `msg.sender`.
- The caller supplies the vault creation code. The factory accepts it only if its
  hash equals the `vaultCreationCodeHash` fixed at construction, so every vault
  from one factory runs the audited build and uses the factory's passport registry.
- The factory has no admin, no upgrade path and no call into any vault.
- The app trusts a vault only if all of these hold: the event came from the factory
  address in the platform manifest; the factory bytecode hash and code hash match the
  manifest and the current build; `factory.vaultOwner(vault)`, `vault.owner()` and the
  event owner agree; the vault's passport registry is the set's registry; the asset is
  the native asset (v1); the vault has code.
- The pre-factory vault keeps an exact runtime-hash check.

## Indexer behaviour

- Scans in windows of at most 10,000 blocks (the RPC limit), starting at
  `factory.deployBlock` or the stored cursor.
- Each window commits its rows and the cursor in one batch.
- The stored cursor trails the head by `confirmations` blocks. Rows whose
  `created_block_hash` no longer matches the chain are deleted and rescanned.

## Platform manifest

`deployments/platform-<profile>.json` or the `GUARDIAN_PLATFORM_JSON` environment
variable. Format is documented at the top of `web/server/vaults/platform.mjs`.
The chain-400 manifest is `deployments/platform-live-me.json`.

## Phase 1 exit check

`tests/integration/tenant-vaults.test.mjs` covers: two wallets creating separate
vaults; a look-alike factory and a directly deployed vault ignored; tampered creation
code refused; a factory pinned to another build refused; paginated scan; resume;
reorg; legacy registration. `GuardianVaultFactory.t.sol` covers per-owner configure
and recover, with wrong-owner attempts failing.

## Live deployment (chain 400, 2026-12-16)

Registry set `set-1` and its factory are recorded in `deployments/platform-live-me.json` together with the legacy vault.
The admin is `0x413f530F6f5b4c0cB10f460F2Cb2D71dea5CEac8` (single dedicated key, D6). A read-only run of the indexer
against the chain registered the legacy vault, verified it, and scanned the factory with no vaults yet.

## Review notes

Manual review of the factory, indexer and verifier path found no exploitable issue.
An unrecognised vault returns 404 from the verifier. The verifier endpoint is public and
each vault request makes a few RPC reads, as the existing endpoints do; rate limiting
belongs with the Phase 2 route work.

## Not done in Phase 1

- Registering the issuer on the new identity registry. Only the admin key can call `rotateIssuer`.
- Live two-wallet check: two funded test wallets creating vaults through the factory on chain 400.
- The `solidity-auditor` skill scan. A manual review found no issue.
- Resolving the vault from receipt logs and any UI for choosing a vault (Phase 2).
- A scheduled Worker that runs the indexer. The function is ready; wiring it to a
  cron trigger belongs with the Phase 2 tenant routes.
