# Phase 0: tenant and contract design

Records for Phase 0 of `docs/multi-user-platform-plan.md`.

| Record | Content |
| --- | --- |
| [`01-decisions.md`](01-decisions.md) | The eight v1 decisions, with measured evidence and proposed parameters |
| [`02-inventory.md`](02-inventory.md) | Every single-owner and single-vault assumption in the code, and its fix |
| [`03-tenant-data-model.md`](03-tenant-data-model.md) | Tenant key, planned migrations `0013` to `0016`, authorization path per resource, retention |
| [`04-threat-model.md`](04-threat-model.md) | Cross-tenant, confused-deputy and admin threats, with the test that proves each control |
| [`05-admin-multisig.md`](05-admin-multisig.md) | 2-of-3 Safe admin: feasibility result, live procedure, signing tooling, incidents |
| [`06-first-tenant-migration.md`](06-first-tenant-migration.md) | Moving the live owner to the first tenant, with rollback |
| [`probes/`](probes/) | The measurement and feasibility probes used above |

## Exit criteria

| Criterion | State |
| --- | --- |
| Architecture decisions approved internally | Done: approved 2026-12-15, including the D4 relayer parameters, D8 token scope, the retention rules in `03`, and D9 observability |
| Each tenant-owned resource has an authorization key and server-side lookup path | Done (`03`); planned SQL checked on local D1 |
| Open parameters of the recorded decisions are set | Done. The multisig operators and incident response time no longer apply (D6) |
| Registry admin decided | **Single dedicated admin key, risk accepted** (your decision, 2026-12-16; replaces the 2-of-3 multisig) |

## Multisig dropped

On 2026-12-16 you dropped the multisig and accepted a single admin key (decision D6).

- The multi-tenant launch is no longer blocked on the multisig.
- The registry admin is immutable, so changing it later means a new registry set.
- `05-admin-multisig.md` stays as a record of the design and the Anvil feasibility result.

## Reproducing the probes

The probes run outside the repository so they add no dependencies.

- **Factory:** copy `contracts/src` and `probes/ProbeVaultFactory.sol` into a
  temporary Foundry project, add `probes/FactoryMeasure.t.sol` as a test, then
  run `forge test -vv`.
- **Safe:** in a temporary folder, run
  `npm i @safe-global/safe-contracts@1.4.1 viem@2.58.8`, then
  `anvil --chain-id 400` and
  `node safe-feasibility.mjs <rpc-url> <path to IdentityAttestationRegistry.json from forge build>`.
