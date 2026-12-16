# Phase 3: per-agent signing and payment routing

Status: built and tested locally, reviewed, and deployed to staging
(`https://guardian-verifier-staging.abbasbhp787.workers.dev`, app version
`46f83af3-ed08-4cd9-b6a6-5286d77f70eb`; relayer `61ff3f3c-4b9b-4624-9eab-b6353bde549d` with its
one-minute cron). `scripts/staging-phase3-smoke.mjs` checks the new routes on staging without
keys or transactions; results are in `evidence/phase3/staging-smoke.json`. Not released to
production.

Found on staging: the original vault has three mandates. Agents 1 and 2 are revoked; agent 3
is active. The production public config still sets `GUARDIAN_AGENT_ID=2`. Before the
production release, set it to `3`, or have the owner activate agent 3 so it becomes the
vault's selected agent. Otherwise the one-active rule blocks the original vault's payments.

## What the contracts already guarantee

`GuardianVault.requestPayment` accepts an intent only when the mandate's vault is this
vault, its owner is this vault's owner, and the intent was signed by the mandate's
signer. A revoked or expired mandate is denied (`MANDATE_REVOKED`, `MANDATE_EXPIRED`).
`AgentPassportRegistry.enroll(…, replacesAgentId, …)` revokes the replaced mandate in
the same transaction. So an agent of vault A cannot pay from vault B, and an old
agent's already-signed intents are denied once it is replaced. Phase 3 adds the
app-level rules around this.

## One active agent per vault

The registry lets a vault owner enroll any number of mandates, so the rule is the app's,
not the chain's.

- `web/server/vaults/mandates.mjs` lists every mandate of a vault from `AgentRegistered`
  logs filtered by the indexed `vault` topic (≤10,000-block windows, cursor per vault in
  `chain_cursors`, rows cached in `vault_agents`). Revoked and expiry state is read from
  `getMandate` on every check, never cached. A cached row whose mandate no longer belongs
  to the vault (a reorganized enrollment) is dropped.
- Enrollment (`/api/owner/claims`) is allowed only as the vault's first mandate, or as
  the replacement of exactly the active one. Activation requires the new mandate to be
  the only active one.
- Payment preparation and agent signature submission require the selected agent to be the
  vault's **only** active mandate. Otherwise they return `409` with every active mandate.
  The message says that a direct contract request from any active mandate can still pass
  while it stays active.
- `GET /api/owner/agents` (owner) and `GET /api/verify/vaults/{vault}/mandates` (public)
  list every mandate with its state. The owner page shows them in **Agent mandates**, with
  a warning when more than one is active and a **Revoke** button
  (`POST /api/owner/agents/revoke` prepares the owner's `revoke` transaction).

## User-managed agent signing (D2)

Guardian holds no tenant agent key. For a factory vault:

1. The owner prepares a payment (`POST /api/owner/payment-operations`). Guardian checks
   vault, policy, payee and the one-active rule, then returns `202` with
   `status: "awaiting-agent-signature"` and the exact EIP-712 `typedData`.
2. The agent signs that typed data with its own key.
3. The agent sends `{ requestHash, signature }` to `POST /api/agent/payment-signatures`.
   No session is needed: the signature proves the key. Guardian accepts it only for a
   waiting operation, recovered to the mandate's signer, before the intent deadline,
   while that mandate is the vault's only active one, and only once.
4. The shared relayer submits it. The owner page follows the status as before.

The legacy vault keeps the hosted signer.

Every operation records `chain_id`, `vault_address` and `agent_id`. The relayer refuses an
intent whose agent differs from the operation's.

## Shared relayer fairness

The relayer keeps one unconfirmed transaction at a time. Before each relay, Guardian now
records the outcome of earlier operations whose transactions are already mined and final
(`web/server/payments/relayer-queue.mjs`), so a tenant that never reads its payment
status does not block the next tenant.

## Cancelling stuck relayer transactions (D4)

`web/server/payments/relayer-cancel.mjs` (`cancelStuckRelays`), run by the relayer Worker:

- every 5 minutes, from the `guardian-ops` scheduled Worker (`POST /cancel-stuck`);
- whenever a relay finds the shared nonce held by another operation;
- on demand through the private `POST /cancel-stuck`.

A relayed payment is cancelled when its transaction is still unmined 120 seconds after the
signed intent's deadline. By then the vault would deny it anyway (`INTENT_EXPIRED`).
The relayer signs a 0-value transfer to itself with the same nonce and a fee at least 12.5%
higher (or the current estimate, if higher), within `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI`.
It records the cancellation (`status=cancelling`, migration 0018 keeps the signed
cancellation for rebroadcast) before broadcasting it. On a later run:

- cancellation mined: the operation ends as `cancelled`, a final state that no longer blocks
  the relayer; the tenant's gas reservation is settled at the cancellation's cost;
- original mined first: the operation returns to `submitted` and is reconciled as usual.

A cancellation Guardian did not send still ends as `replaced`, which keeps blocking for
operator review, as before.

## Tests

`tests/integration/tenant-agents.test.mjs` runs two tenants on Anvil through the app's
own route handlers, the agent signature path and the real relayer Worker:

| Case | Result |
| --- | --- |
| Payment signed by the tenant's own agent | Executed; status `confirmed-executed` |
| Retry with the same operation ID | Same operation and transaction |
| Bob's agent signs Alice's payment | `403` |
| Alice's agent signature against Bob's vault, sent directly | Reverts `InvalidRequest` |
| Bob reads Alice's operation | `404` |
| Reused signature | `404` |
| Above the per-transaction cap | `PER_TRANSACTION_CAP` denial |
| Intent prepared, then vault frozen | `VAULT_FROZEN` denial; no new payments prepared; recovery works while frozen |
| Second mandate enrolled directly | Both listed; preparation and signature submission `409`; the other tenant unaffected; signing resumes after revoke |
| Replace | Old mandate revoked in the same transaction; its signed intent is denied `MANDATE_REVOKED`; recovery unaffected |
| Agent and relayer keys | `setSpendingCaps`, `setFrozen`, `recover`, `approvePayee` all revert `Unauthorized` |
| Receipts | Each decision resolves to its own vault; each operation row carries its vault |
| Unpolled payment of tenant A | Settled by tenant B's relay |
| Relayed payment dropped from the pool | Not cancelled before deadline + 120 s; then cancelled once by a 0-value self-transfer on the same nonce; ends `cancelled`; the next tenant pays normally |

`tests/mandate-rules.test.mjs` covers the one-active and enrollment rules, and
`tests/relayer-cancel.test.mjs` the cancellation fee bump.

## Security review (2026-12-16)

An independent review of the Phase 3 diff found no way for an outsider to cause a
payment, a relay or relayer gas spend. It found one medium issue and three to verify:

| Finding | Fix |
| --- | --- |
| F-1: the public signature endpoint scanned `payment_operations` on every request | Migration 0019 indexes waiting request hashes; the lookup is an exact match; 30 requests a minute per client IP (`consumeBudget`) |
| V-1: a signature viem recovers but the vault rejects (high s, or v not 27/28) could be attached and wedge an operation | Refused before anything is stored; tested with the malleable form of a valid signature |
| V-2: the public mandate list had no cost bound | At most 3 log windows and 50 mandates per request; 20 requests a minute per client IP |
| V-3: a missing cancellation receipt was read as "original mined" | The row stays `cancelling` until either transaction has a receipt |
| V-4: two waiting operations with the same request hash | Not changed: each intent carries a random 256-bit nonce, so request hashes do not repeat |

## Not done in Phase 3

- A live two-tenant run with payments on staging: it needs funded test wallets with an
  ME ID association, and vault creation in the app is Phase 4.
- Agent integration instructions and an agent SDK call for step 3 (Phase 4 onboarding).
- On-chain exclusivity (an `activeAgent[vault]` mapping) is deferred, as the plan says.
- Several concurrent mandates with independent limits need per-mandate caps in the
  contract first; not started.
