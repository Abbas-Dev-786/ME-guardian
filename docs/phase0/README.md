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
| Open parameters of the recorded decisions are set | Done except two: the names of the three multisig operators, and the incident response time (`05`) |
| A 2-of-3 multisig is deployable and verifiable on chain 400 | **On hold** (your decision, 2026-12-15). Proven on Anvil with chain ID 400; the live check waits until you name the operators |

## Multisig on hold

The multisig work is paused by your decision of 2026-12-15. Until it resumes:

- Phase 1 builds and tests the factory, registries and indexer on local chains (Anvil), with a local test admin.
- No new registry set is deployed on chain 400. The admin is immutable, and no single personal key may stand in for the multisig (decision D6).
- The multi-tenant launch stays blocked on this item.

To resume: name the three operators and the incident response time, then run `05-admin-multisig.md` steps 1 to 4.

## Reproducing the probes

The probes run outside the repository so they add no dependencies.

- **Factory:** copy `contracts/src` and `probes/ProbeVaultFactory.sol` into a
  temporary Foundry project, add `probes/FactoryMeasure.t.sol` as a test, then
  run `forge test -vv`.
- **Safe:** in a temporary folder, run
  `npm i @safe-global/safe-contracts@1.4.1 viem@2.58.8`, then
  `anvil --chain-id 400` and
  `node safe-feasibility.mjs <rpc-url> <path to IdentityAttestationRegistry.json from forge build>`.
