# Phase 0 registry admin: 2-of-3 Safe on chain 400

> **Dropped** on 2026-12-16 (your decision, D6): the registry admin is a single dedicated key and the risk is accepted. This file is kept as a record of the design and the Anvil feasibility result. It is not an open task.

Decision (yours): the new `IdentityAttestationRegistry` has a Guardian-controlled
2-of-3 multisig as its immutable `admin`, held by three independent project
operators. No tenant, issuer signer or relayer key holder may control it alone.
If a suitable multisig cannot be deployed and verified on chain 400, the
multi-tenant launch is deferred rather than using a single key.

## Why Guardian deploys Safe itself

Chain 400 has no Safe contracts at the canonical addresses and no deterministic
deployer (checked with `eth_getCode`).

Safe's canonical path for a new chain needs the Safe team to deploy their
singleton factory. You open an issue and fund a deployer. Safe reviews these
about every two weeks, so it is an outside dependency
([Safe docs](https://docs.safe.global/core-api/safe-contracts-deployment)).

The Safe v1.4.1 `Safe` and `SafeProxyFactory` contracts have no
constructor-set immutables. A copy deployed with a normal transaction from the
official release artifacts therefore has exactly the runtime code that Safe
publishes for its canonical deployments. That makes the copy verifiable without
the Safe team. The published code hashes, from
[safe-deployments](https://github.com/safe-global/safe-deployments/tree/main/src/assets/v1.4.1):

| Contract | Published runtime code hash |
| --- | --- |
| `Safe` 1.4.1 | `0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4` |
| `SafeProxyFactory` 1.4.1 | `0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317` |

Content was rephrased for compliance with licensing restrictions.

## Feasibility result (Anvil, chain ID 400)

`docs/phase0/probes/safe-feasibility.mjs` used the official
`@safe-global/safe-contracts@1.4.1` artifacts, installed outside the repository.

| Check | Result |
| --- | --- |
| `Safe` deployed by a normal deployer has the published code hash | Pass (5,139,929 gas) |
| `SafeProxyFactory` has the published code hash | Pass (711,231 gas) |
| 2-of-3 Safe created; owners and threshold read back | Pass (283,416 gas) |
| `IdentityAttestationRegistry` deployed with the Safe as `admin` | Pass |
| A single operator calling `rotateIssuer` directly is refused | Pass |
| A Safe transaction with 1 of 3 signatures is refused | Pass |
| A Safe transaction with 2 of 3 EIP-712 signatures runs `rotateIssuer` | Pass (103,172 gas) |

Total gas is about 6.3M, roughly 4.4e-11 MEC at 7 wei. No Safe UI or
transaction service was used: owners sign the standard `SafeTx` EIP-712 typed
data with any wallet that supports `eth_signTypedData_v4`, and anyone submits
`execTransaction`.

**Not yet proven:** that chain 400's node accepts these deployments, and that
the operators' real wallets produce valid `SafeTx` signatures. That needs the
live run below. The live run is not done, because it needs your go-ahead and
the three operators.

## Live procedure (chain 400)

1. **Name the three operators** and record their public addresses. Each address
   must differ from every tenant owner, the issuer signer, the relayer, and the
   legacy owner `0x4110…b554`.
2. **Deploy Safe.** From a funded deployer key with no other role, deploy
   `Safe` and `SafeProxyFactory` from the pinned `@safe-global/safe-contracts@1.4.1`
   artifacts. Compare each runtime code hash with the table above, and stop if
   either differs.
3. **Create the Safe.** Call `createProxyWithNonce` with `setup(owners = the
   three operators, threshold = 2, no modules, no fallback handler, no payment)`.
   Read back `getOwners()` and `getThreshold()`, and check that the proxy's
   singleton slot (`slot 0`) holds the verified `Safe` address.
4. **Rehearse.** Run a no-op Safe transaction (for example, a zero-value call to
   the Safe itself) signed by each pair of operators: A+B, A+C and B+C. This
   proves every operator's wallet signs correctly before the Safe gains any
   authority.
5. **Deploy the registries.** Deploy `IdentityAttestationRegistry(admin = Safe)`
   and `AgentPassportRegistry(identityRegistry)`. Then, through 2-of-3 Safe
   transactions, call `setPassportRegistry` and `rotateIssuer` with the issuer
   signer held by the identity Worker.
6. **Record evidence.** Store all addresses, transaction hashes, the code
   hashes, the owners and threshold, and the rehearsal results in
   `evidence/phase0/admin-multisig.json`. Add the registry set to the platform
   manifest's approved list.

**Stop rule:** if step 2 or 3 fails to verify, or step 4 cannot get valid
signatures from all three pairs, the multi-tenant launch is deferred (your
condition). Nothing in steps 1 to 4 gives the Safe any authority, so stopping
there is safe.

## Signing tooling

A small operator script, written in Phase 1:

- builds the `SafeTx` typed data for a named admin action;
- collects signatures, as a signed JSON file per operator;
- sorts them by signer address;
- simulates the call before submitting `execTransaction`.

The script shows the decoded call (target, function, arguments) to every
signer. The Anvil probe already contains the working typed-data and submission
code.

## Incident procedure

| Event | Action | Needs |
| --- | --- | --- |
| Issuer key suspected compromised | `quarantineEpoch(issuerId, epoch)`, then `rotateIssuer` to a new signer | 2 of 3. Quarantine suspends every mandate enrolled under that epoch, for all tenants |
| One claim must be revoked | `revokeClaim`, which the current issuer signer can also do alone | 1 issuer or 2 of 3 |
| One operator key lost or compromised | Safe `swapOwner` to a replacement operator | The other 2 |
| Two operator keys lost | The Safe can no longer act. The registry admin is immutable, so deploy a new registry set and migrate tenants | Treat as a platform rebuild |

Operators must be reachable within an agreed response time, which you should
set, and keep their signing keys separate from any Guardian role keys.
