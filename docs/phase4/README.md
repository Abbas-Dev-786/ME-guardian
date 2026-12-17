# Phase 4: multi-user beta

Status: built, reviewed, deployed to staging and released to production (2026-12-17). A
live two-tenant run on chain 400 passed on staging. The beta itself has not started: it
needs participants and an independent reviewer (`beta-plan.md`).

## Staging

Migrations through 0022 on `guardian-identity-staging`. One scheduled Worker,
`guardian-ops-staging` (`*/5 * * * *`), runs the monitor and stuck-transaction
cancellation every 5 minutes and retention daily at 03:00 UTC. The relayer and jobs
Workers have no cron (free plan: 5 cron triggers per account).

| Check | Result |
| --- | --- |
| `scripts/staging-phase4-smoke.mjs` (`evidence/phase4/staging-smoke.json`) | 6 of 6: factory route, refusals on the agent and onboarding routes, stop-switch drill (open → paused → open), per-client rate limit |
| Phase 3 staging checks | 9 of 9 |
| Two-owner check (`evidence/phase2/staging-two-owner.json`, 2026-12-17) | 15 of 15: two test wallets with ME IDs each created a factory vault; each sees only its own; cross-vault, legacy-vault and no-session requests refused |
| Live two-tenant run (`evidence/phase4/staging-live-payments.json`, 2026-12-17) | 5 of 5: each owner enrolled and activated a user-managed agent through the staging API (ME ID found by `getMeIdByAddress`, claim signed by the identity Worker); each agent started a 0.0000001 MEC payment that executed on chain (`0xb54dc586…c9718`, `0x10a3a219…3dec7`) and shows as executed in the verifier; agent A asking to pay from B's vault got 403 |

For the live run the staging relayer `0x6Fe03ad3Bc367c44B67514E137054798b1161a91` was
funded with 0.002 test MEC (tx `0x81ea1a6e…d758`).

## Production (2026-12-17)

Released from `phase-4-beta` at `ee03471` with the user's approval, following
`docs/phase2/rollout.md` steps 4 and 5.

| Step | Detail |
| --- | --- |
| Restore point | `guardian-identity` Time Travel bookmark `0000038e-00000000-00005144-bf988d3f1d4c2f2a9d3e5e5daedd9216` |
| Migrations | 0018 to 0022 on `guardian-identity` (adds a column, indexes, `platform_control` with payments open, `vault_agents.label`, `alert_state`) |
| Public config | `GUARDIAN_PLATFORM_JSON` (`deployments/platform-live-me.json`) added; limits kept as before: 250000000000000 base units per payment, 10 operations per vault per UTC day, relayer gas limit 500000 |
| Workers | identity `guardian-phase3-identity` `438f11ab…`, signer `a35e4570…`, relayer `920e0954…`, jobs `77ec994d…`, `guardian-ops` `78c5c3cb…` (new, `*/5 * * * *`), app `808c6903…` |
| Secrets | Issuer key moved to the identity Worker and deleted from the app. New relayer and jobs service tokens set on their Workers, the app and `guardian-ops` |
| Checks (`evidence/phase4/production-smoke.json`) | 12 of 12, run again after the issuer key left the app: public routes and verifier; no-session refusal; a test wallet sees only its own vault and is refused another's; its one active mandate is listed; the identity Worker signs an enrollment claim (prepared, not sent) |

Account cron triggers: `guardian-arena-reconciler`, `guardian-ops`, `guardian-ops-staging`
(3 of 5). Both ops Workers were seen running on schedule on 2026-12-17 at 05:40 and 05:45
UTC (`wrangler tail`): `Ops run {"monitor":"ok","cancelStuck":"ok"}`. A successful
`cancelStuck` also shows the new relayer service token is accepted.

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
| Monitoring | Workers logs and traces (D9). `guardian-ops` checks health every 5 minutes and records alerts in `alert_state` (`alerting.md`). By the owner's decision (2026-12-17) alerts go to the Workers logs only; no webhook is set. |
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

- The limited beta: participants and their feedback (`beta-plan.md`).
- An independent reviewer outside this project. The review above was done by a separate
  automated reviewer.
- `phase-4-beta` is not yet merged to `main`; production runs that branch.
