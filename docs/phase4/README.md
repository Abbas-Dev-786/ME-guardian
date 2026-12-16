# Phase 4: multi-user beta

Status: built and tested locally, reviewed, and deployed to staging. The beta itself has
not started: it needs participants, an independent reviewer and live testnet runs
(`beta-plan.md`).

## Staging

Migrations through 0021 on `guardian-identity-staging`. Workers (2026-12-16): app
`64787959-5857-48cb-9436-751774587307`, identity `2fa178a9…`, signer `e3baf1ad…`, relayer
`9f913cf9…` (cron every minute), jobs `838f85eb…` (cron `37 3 * * *`), retention
`guardian-retention-staging` `f3f843d5…` (cron `17 3 * * *`).

`scripts/staging-phase4-smoke.mjs` (`evidence/phase4/staging-smoke.json`) passes 6 of 6:
the factory route, refusals on the new agent and onboarding routes, a stop-switch drill on
the staging database (open → paused with the reason → open), and the per-client rate limit.
The Phase 3 staging checks still pass 9 of 9.

## Onboarding

| Plan item | Where |
| --- | --- |
| Create the owner vault through the factory | Owner page → Vault → **Create vault** (`web/app/owner/create-vault.jsx`). The page checks the creation code against the factory's pinned hash before sending. `GET /api/vault-factory` gives the factory. |
| Setup progress | **Set up this vault** checklist from chain state (`GET /api/owner/onboarding`): ME ID, limits, supplier, agent, funds, first payment. |
| Agent with a name and mandate expiry | Enrollment form: name (owner-only), 1–30 days. |
| Each agent's state, requests, decisions, revocation | **Agent mandates** panel: state, recent requests and outcomes per agent, Revoke. |
| External agent | The agent asks for a payment itself (`POST /api/agent/payment-requests`), signs the returned intent and submits it. `docs/phase4/agent-integration.md`, `web/shared/agent-client.mjs`, `web/scripts/agent-pay.mjs`. |
| Supplier setup, funding, freeze and recovery | Existing owner page controls, described in `owner-guide.md`. |
| Account recovery support | `owner-guide.md`: what only the owner wallet can do, what to do when something goes wrong, and that a lost owner wallet cannot be recovered by anyone. |

## Operations

| Plan item | Where |
| --- | --- |
| Stop control | `platform_control` (migration 0020). While paused: no payment is prepared, no agent signature accepted, nothing relayed. Owner wallet actions and stuck-transaction cancellation still work. `incident-runbook.md` §2. |
| Per-tenant budgets | Relayer gas per vault and global (Phase 2); payment operations per vault per day; model jobs per owner (20) and for the platform (500) per UTC day, one guarded insert; ME ID lookups per wallet per minute (6) and per day (20), and for the platform per day (2,000). |
| Rate limits | Per client network (IPv6 /64) on every public route: agent requests and signatures (30/min), verifier routes (30/min, vault mandate list 20/min), sign-in routes (20/min) before the global bucket; signing in skips the global bucket. |
| Privacy controls | Retention rules run daily: the `guardian-ops` scheduled Worker, daily, for the identity database and (through the jobs Worker) for proposals (`web/server/retention.mjs`). Bounds for the chain-dependent rules are documented in the code. |
| Monitoring | Workers logs and traces (D9). Alerting is not set up; signals are listed in `incident-runbook.md`. |
| Incident and key-rotation runbooks | `incident-runbook.md`, `key-rotation-runbook.md`. |
| On-chain deployment claims | `scripts/verify-platform.mjs` checks 15 claims read-only; all hold (`evidence/phase4/platform-claims.json`). What it does not check is listed in the evidence file. |

## Independent review of tenant boundaries (2026-12-16)

A clean-context review found **no way for one tenant or an unauthenticated caller to
read or change another tenant's vault, payments, jobs or mandates**. Findings were
about shared resources and were fixed:

| Finding | Fix |
| --- | --- |
| F1: one client could fill the global identity bucket and block sign-in for everyone | Per-network limit first; signing in skips the global bucket |
| F2: ME ID lookups bounded only by sybil-prone keys | Per-wallet daily cap and a platform daily cap; claims charge all three |
| F3: model job cap was check-then-insert and per owner only | One guarded insert with per-owner and global daily caps; tested under concurrency |
| F4: verifier routes had no rate limit and did unindexed scans | Per-network limit; expression indexes (migration 0021) |
| F5: agent requests did chain work before checking the signer | Database pre-check against the selected agent's stored signer before any chain read; IPv6 grouped by /64 |
| N3: agent request text had no chain binding | `chainId` is part of the signed text |
| `verify-platform.mjs` overstated some claims | Claims now say exactly what is compared; missing code is a FAIL, not a crash; deploy block, epoch quarantine and legacy registries checked; unpinned registry code recorded as observed |

Open items from the review, recorded rather than fixed:

- N1: the global relayer gas budget (1e12 wei/day) is shared; about 34 vaults at their
  full per-vault budget would use it up. Enrolling needs an ME ID association, which
  limits sybil vaults. Watch it in the beta.
- N2: an operation left `orphaned`, `ambiguous`, `replaced` or `failed` with a signed
  transaction still holds the shared relayer lane until an operator resolves it
  (`incident-runbook.md`, stuck nonce).
- N5: the agent and the owner share the vault's daily operation allowance (10).
- N6: the hosted legacy signer does not read the stop switch; the relayer does, so
  nothing is broadcast while paused.

## Tests

| File | Covers |
| --- | --- |
| `tests/integration/tenant-agents.test.mjs` | Agent-initiated payment with the client helper; wrong key, stale and tampered requests refused; stop switch blocks preparation and signatures and recovery after clearing |
| `tests/retention.test.mjs` | Every retention rule, including the chain-dependent supplier-proof rule, and that a second run changes nothing |
| `tests/tenant-jobs.test.mjs` | Model job caps per owner and global, retries not counted, parallel requests |
| `tests/request-budget.test.mjs` | Per-client limits, ME ID daily caps, IPv6 /64 grouping |

## Not done in Phase 4

- The limited beta: participants, a live two-tenant run on chain 400 with funded wallets
  that have an ME ID, feedback (`beta-plan.md`).
- An independent reviewer outside this project. The review above was done by a separate
  automated reviewer.
- Alerting.
- Production release (`docs/phase2/rollout.md`).
