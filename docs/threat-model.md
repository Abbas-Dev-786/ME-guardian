# Threat model

Scope: the multi-user release, which runs on chain 400 with native MEC and test funds only. Each threat names the control and the test or check that proves it. The contracts have not had an independent audit. See [security.md](security.md) for the overall trust assumptions.

## Assets

- Vault funds, each controlled on chain by its owner and agent mandate.
- Each tenant's private data: identity evidence, supplier signatures, model
  proposals and payment history.
- The registry admin (single dedicated key, D6), the issuer key, the shared relayer key and
  gas balance, and the legacy agent key.
- Availability of the shared relayer and the ME ID lookup budget.

## Threats

| # | Threat | Control | Proof |
| --- | --- | --- | --- |
| T1 | Tenant A reads or changes tenant B's data through an API by sending B's vault, operation or job ID | The route resolves the vault from server state plus an on-chain `owner()` check; every query is scoped by `(chain_id, vault_address)` and the owner | Cross-tenant negative tests on every owner route and Worker |
| T2 | **Confused-deputy signer:** an authorized request makes the hosted signer sign for another vault | The signer reads vault and agent from the stored operation and checks the vault, the mandate's vault and the signer address against chain at the prepared block (this check exists today). New tenants use external signers, so the hosted signer never holds their keys | Signer test with a forged operation row pointing at another vault |
| T3 | Confused-deputy relayer: the relayer submits a request built for another tenant | The relayer only submits the stored signed intent. The vault checks the signature, mandate and owner on chain, so a mis-routed intent can only be denied. Gas is charged to the stored vault's ledger | Relay test with a mismatched operation |
| T4 | One tenant blocks the others on the shared relayer nonce | Per-tenant gas budget reserved before the nonce; a stuck transaction is cancelled 120 s after the intent deadline (D4) | Stuck-nonce test on Anvil: a second tenant pays within the timeout |
| T5 | Fake vault announcement: someone makes a vault look like it belongs to a victim | The factory sets `owner = msg.sender`. The app accepts only `VaultCreated` events from the pinned factory, with matching on-chain `owner()`, an approved registry set and the pinned creation-code hash | Factory and indexer tests with a look-alike factory and foreign events |
| T6 | Lookalike or unknown vault code | Factory trust (D5): the code hash is pinned in the factory constructor and the manifest | Tampered creation code rejected |
| T7 | A registry admin abuses or loses the key: a mass quarantine or a rogue issuer | A dedicated admin key, separate from every tenant, issuer, relayer and owner key and kept off the app machines. **Residual risk accepted by the project owner (2026-12-16):** one stolen key can forge claims or quarantine all tenants, and a lost key can never rotate an issuer | Admin address read from `admin()` on chain and checked against the manifest before a registry set is approved |
| T8 | Issuer key stolen from the web app, used to mint ME ID claims for any wallet | The issuer key moves into the isolated identity Worker; the web app holds no issuer key | Config test that the web environment has no issuer key |
| T9 | ME ID lookup cost exhausted by one wallet | Per-wallet lookup budget (`identity_lookup_budget`) plus a global cap | Rate-limit test with two wallets |
| T10 | Duplicate or concurrent submission causes a double payment | The operation ID is idempotent per owner; guarded D1 updates have one winner; vault nonces are single-use | Existing concurrency tests on D1, extended to per-vault scope |
| T11 | An agent enrolled directly on chain, outside the app, adds a second active mandate | The app enumerates every mandate from `AgentRegistered` logs, shows them, and blocks app-managed signing until extras are revoked. It cannot stop direct contract calls, and says so | Direct-enrollment test |
| T12 | The verifier shows a decision under the wrong tenant | The verifier resolves the vault from the receipt log and checks it against factory events | Verifier test with a receipt from a non-factory vault |
| T13 | Private data leaks in public records or logs | Public views drop `private_evidence`, signatures and proposal text; routes return generic errors (as today) | Existing privacy assertions, extended per tenant |
| T14 | Arena state or keys mix with tenant state | The arena keeps its own Workers, keys and singleton tables, and its production-deployment guard | `tests/arena-isolation.test.mjs` passing |
| T15 | Local operator state leaks: generated role keys in `.guardian/d1-state` | The operator database is local only, its token is held only by operator scripts, and the directory is gitignored and kept out of backups and evidence  | `gate_private_state` is isolated in the operator database |
| T16 | ME Pass account hint is forged, replayed or shown to another browser | Hashed browser cookie, unique hashed provider auth code, once-only atomic state transition, `userAuthInfo` check of app code, scope and address, 10 minute expiry, late and duplicate callbacks ignored, results returned only to the owning browser. The hint grants nothing: wallet signature, vault ownership and the explicit consent decision remain required | `tests/me-pass.test.mjs`: crossed browsers, wrong app code, duplicate and late callbacks, ambiguous parameters, no session, pairing decision, credential or transaction created |
| T17 | ME Pass data leaks through storage, logs or traces | Only a validated lowercase address is stored; tokens, personal fields and the secret never are; errors carry codes only; query strings are redacted | `tests/me-pass.test.mjs`: table dump and log capture |

## Accepted risks for v1

- A shared relayer can still block other tenants for up to about 12 minutes per stuck transaction (T4).
- Direct contract calls can bypass the app's one-mandate rule (T11). The vault's caps still bound the loss.
- Registry quarantine is global: one quarantine suspends every tenant enrolled under that issuer epoch (T7).
- Cloudflare D1 tokens are account-wide, so isolation between staging and production depends on separate accounts (D8).

## Reviews

Two reviews were done on 2026-12-16 by separate automated reviewers working from clean context. Neither was an outside audit.

**Agent routing review.** It found no way for an outsider to cause a payment, a relay or relayer gas spend. Findings and fixes:

| Finding | Fix |
| --- | --- |
| The public signature endpoint scanned `payment_operations` on every request | Migration 0019 indexes waiting request hashes. Exact-match lookup, 30 requests a minute per client network. |
| A signature that viem recovers but the vault rejects (high `s`, or `v` not 27 or 28) could wedge an operation | Refused before anything is stored |
| The public mandate list had no cost bound | At most 3 log windows and 50 mandates per request, 20 requests a minute per client network |
| A missing cancellation receipt was read as "original mined" | The row stays `cancelling` until either transaction has a receipt |

**Tenant boundary review.** It found no way for one tenant or an unauthenticated caller to read or change another tenant's vault, payments, jobs or mandates. Findings about shared resources were fixed:

| Finding | Fix |
| --- | --- |
| One client could fill the global identity bucket and block sign-in for everyone | Per-network limit first. Signing in skips the global bucket. |
| ME ID lookups were bounded only by keys that are cheap to create | Per-wallet daily cap and a platform daily cap |
| The model job cap was check-then-insert and per owner only | One guarded insert with per-owner (20) and platform (500) daily caps, tested under concurrency |
| Verifier routes had no rate limit and did unindexed scans | Per-network limit and expression indexes (migration 0021) |
| Agent requests did chain work before checking the signer | Database pre-check against the selected agent's stored signer first. IPv6 grouped by /64. |
| Agent request text had no chain binding | `chainId` is part of the signed text |

Open items recorded rather than fixed:

- The global relayer gas budget (1e12 wei a day) is shared. About 34 vaults at their full per-vault budget would use it up. Enrolling needs an ME ID association, which limits throwaway vaults.
- An operation left `orphaned`, `ambiguous`, `replaced` or `failed` with a signed transaction still holds the shared relayer lane until an operator resolves it ([`operations/incident-runbook.md`](operations/incident-runbook.md), stuck nonce).
- The agent and the owner share the vault's daily operation allowance (10).
- The hosted signer for the original vault does not read the platform stop switch. The relayer does, so nothing is broadcast while payments are paused.
