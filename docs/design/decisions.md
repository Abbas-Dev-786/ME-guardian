# Decision records

Design decisions for the multi-user platform (D1 to D9), with the measurements behind them. **Decided** means the project owner approved it. Values proposed here were approved on 2026-12-15. They are still the decisions in force unless a note says otherwise.

## D1. Vault creation: permissionless factory, caller is owner (Decided)

`GuardianVaultFactory.createVault` sets `owner = msg.sender` and takes no
owner parameter, so nobody can create or announce a vault for someone else.

Measured with a probe factory on Anvil (a throwaway probe that is no longer in the repository):

| Measure | Value |
| --- | --- |
| Factory runtime size | 1,646 bytes (22,930 under the 24,576 limit) |
| Factory deployment | about 452,000 gas |
| Vault creation through the factory | about 4.78M gas, including 24,019 bytes of creation code as calldata |
| Vault creation code | 24,019 bytes (1,133 under the initcode limit) |

The probe also confirmed:

- The vault owner is the caller.
- Two owners using the same salt get different vaults.
- Their runtime code hashes differ.
- Tampered creation code is rejected.
- One owner cannot reuse a salt.

At chain 400's current 7 wei gas price, creating a vault costs about 3.3e-11 MEC.

## D2. Agent signing: user-managed external signers (Decided)

Guardian holds no user agent keys. The existing hosted signer key stays for the original demo vault, and the signer Worker refuses any other vault. A plan to move the original owner to a factory vault was written but not carried out. The original vault remains in the platform manifest as a legacy entry.

## D3. One active mandate per vault, enforced by the app (Decided)

The contracts allow more than one active mandate. The app lists all of them
from `AgentRegistered` logs filtered by the indexed `vault` topic (see D7) and
refuses app-managed signing while more than one is active.

## D4. Relayer: one shared address with bounded blocking (Decided)

Measured on chain 400 at block 5,863,584:

| Measure | Value |
| --- | --- |
| Average block time over 1,000 blocks | 4.92 s |
| Base fee | 7 wei |
| Priority fee | 0 |
| `eth_gasPrice` | 7 wei |
| `eth_feeHistory` | supported |
| `txpool_*` | not available |

Without `txpool_*`, a stuck transaction can only be detected by polling the
nonce and the transaction. Live evidence gives these gas costs:

| Transaction | Gas |
| --- | --- |
| Executed `requestPayment` | 73,679 to 74,074 |
| Held payment | about 115,000 |
| Largest relayed call seen | 171,281 |

**Approved parameters:**

| Parameter | Value | Why |
| --- | --- | --- |
| Gas limit per relayed transaction | 300,000 | 1.75 times the largest relayed call observed |
| Max fee per gas | 10,000 wei | Same as the existing arena setting; about 1,400 times the current price |
| Max cost per transaction | 3,000,000,000 wei | Gas limit times max fee |
| Per-tenant daily gas budget | 30,000,000,000 wei | The existing 10 operations a day times the max cost |
| Global daily gas budget | 1,000,000,000,000 wei | Covers about 33 tenants at full use; raise it deliberately |
| Stuck-transaction timeout | Intent deadline plus 120 s (720 s, about 146 blocks) | See below |

The timeout works because the signer only signs intents that expire within
600 s (`cloudflare-signer.mjs`), and after expiry the vault can only deny that
intent. So once the deadline plus a grace period has passed, the relayer
replaces the stuck nonce with a zero-value self-send at a 25% higher fee.
Nothing that could still execute is lost, and the reconciler already
recognizes self-send cancellations (`tests/reconcile-submission.test.mjs`).
This bounds how long one tenant can block others to about 12 minutes.

## D5. Bytecode verification: trust the factory (Decided)

The manifest pins the factory address, the factory runtime hash and the vault
creation-code hash (`keccak256` of the 24,019 bytes). The app accepts a vault
only if all of these hold:

- the vault's `VaultCreated` event came from the pinned factory;
- `owner()` and `supportedAsset()` match the event;
- `passportRegistry()` is in an approved registry set.

The legacy vault keeps its exact `runtimeHash` check.

## D6. Registries: new set, single admin key (Decided 2026-12-16; replaces the 2-of-3 Safe)

The new `IdentityAttestationRegistry` takes one dedicated admin key as its
immutable `admin`. The project owner accepted the risk on 2026-12-16 and dropped
the multisig. The earlier 2-of-3 Safe design was dropped. It is in the git history.

Accepted risk: whoever holds this key can rotate the issuer signer and forge
identity claims, or quarantine an epoch and suspend every tenant mandate
enrolled under it. The admin is immutable, so the key cannot be replaced without
deploying a new registry set and moving tenants to it. Loss of the key means
`rotateIssuer` and `quarantineEpoch` can never be called again.

Conditions that still apply:

- The admin key is a dedicated key. It is not the live owner wallet, the issuer
  signer, a relayer key or any tenant wallet.
- It is generated and kept off the machines that run the app, and is never
  stored in Cloudflare secrets, `.env` files or the repository.
- It is used only for the admin calls (`setPassportRegistry`, `rotateIssuer`,
  `quarantineEpoch`).
- The admin address is recorded in the platform manifest notes and checked against
  `admin()` on chain before any registry set is approved.

## D7. Chain and asset: chain 400, native MEC, test funds (Decided)

Log scans must use windows of at most 10,000 blocks; the RPC rejects anything
larger. Keep a stored cursor and re-read the last `CONFIRMATIONS` blocks after
a restart, to cover reorganizations.

## D8. Remote D1 access through Wrangler (Decided)

Cloudflare offers only two D1 permission groups, **D1 Read** and **D1 Edit**.
Both are scoped to the whole account; a token cannot be limited to one
database. This comes from [community reports and the permission
reference](https://community.cloudflare.com/t/minimum-permission-for-d1-sql-export-http-401-with-d1-read-and-per-database-scope/966876)
and is not stated on an official page, so confirm it in the dashboard first.
Content was rephrased for compliance with licensing restrictions.

**Approved:**

- Put staging and production in separate Cloudflare accounts. The account is
  then the only real isolation boundary for a D1 token.
- Give each operator a D1 Read token for routine inspection.
- Issue a short-lived D1 Edit token only for a migration window, and revoke it
  afterwards.
- Record the token creation and revocation in the change log for that
  migration.

> **Deviation (2026-12-16):** staging runs in the production account under separate
> Worker and database names, because no second account exists. See
> [`../deployment.md`](../deployment.md). Production and staging tokens are therefore not separated
> by account.

## D9. Workers observability (Decided)

Logs and traces are enabled on the app Worker and the seven deployable private Workers:

- `observability.enabled: true`;
- logs at a sampling rate of 1;
- traces at a sampling rate of 0.01, following the Cloudflare `workers-best-practices` skill;
- `redact_query_string: true`, so request URLs never put identifiers into logs.

The local-only `operator-wrangler.jsonc` is excluded. All seven private Worker configs pass `wrangler deploy --dry-run`. The settings take effect on the next deploy.

Workers must never log secrets, tokens or private evidence. The existing logging prints only phase names and fixed causes.

## D10. Agent authentication: credential plus signature (Decided 2026-12-17)

Every agent payment carries a bearer **agent credential** and the agent key's signatures. The signatures stay the authority. The credential adds identification, scopes (`payments`, `status`, `proposals`), fast revocation and per-credential limits. Rejected: signature only, because there would be no revoke or rotate without an on-chain transaction and no scopes.

## D11. MCP: a local stdio server (Decided 2026-12-17)

The MCP server (`packages/guardian-agent-mcp`) runs on the agent's machine with the agent's key, next to the HTTP API. Rejected: a hosted MCP server, which would have to hold agent keys (against D2) or hand signing to MCP clients that cannot sign typed data.

## D12. Old agent routes need a credential too (Decided 2026-12-17)

`/api/agent/payment-requests` and `/api/agent/payment-signatures` are aliases of the v1 routes and require a credential, so a revoked credential cannot fall back to them. Rejected: keeping them open beside v1.
