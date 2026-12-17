# Multi-user Guardian plan

**Goal:** Let independent users create and control their own Guardian vaults, then connect one or more of their own AI agents to request payments under that user's rules.

**Status:** Proposed product and engineering plan. This is a roadmap, not a claim that the current deployment supports open registration or multiple tenants.

## Product model

- A **user** is identified by a wallet they control. ME ID association is checked as part of the configured enrollment flow.
- A **vault** belongs to one owner wallet and one supported chain/asset configuration. The owner controls its funds, suppliers, limits, freeze, and recovery.
- An **agent** is a separately identified signer enrolled by the owner for a particular vault and mandate. The model that proposes a payment does not hold its signing key.
- A **payment request** names its owner, vault, agent, approved supplier/version, amount, and destination. The vault remains the final authority and enforces the active policy on-chain.
- The v1 app allows one active agent mandate per vault. This is an app-level rule, not an on-chain guarantee: `AgentPassportRegistry.enroll` can create multiple active mandates, and `GuardianVault.requestPayment` accepts any unrevoked, unexpired mandate for its vault. The contract applies `perTxCap`, `dailyCap`, and `spent[day]` to the whole vault, and `Mandate` has no per-agent limits, so multiple active agents share one budget. The UI and verifier must show every active mandate, not only the agent selected by the app. Enforcing one active mandate on-chain would require a registry change such as an `activeAgent[vault]` mapping and is deferred.

The first multi-user release should support **one vault per owner per chain and asset**. Supporting multiple vaults per owner can follow after discovery and recovery flows are clear.

## Current starting point

The on-chain pieces already express much of this model: `GuardianVault` stores its owner and policy; `AgentPassportRegistry` records mandates against a vault and checks that the caller owns that vault. The JavaScript adapter also binds a client to a specific deployment and agent.

The hosted application is single-owner and single-vault throughout. `GUARDIAN_EXPECTED_OWNER` is used by owner API routes, payment/signing/jobs/vendor workers, Wrangler vars, Cloudflare preparation scripts, and scripts under `web/scripts/lib`. Workers load one deployment manifest through `deploymentFromEnvironment`, which returns one vault. The signer uses that vault as its EIP-712 `verifyingContract`. A per-request owner is not enough; each operation also needs a trusted per-request vault.

Storage needs tenant and vault scoping in several places:

- `payment_operations` is keyed by `(operation_id, owner_address)` and has no `chain_id`, `vault_address`, or `agent_id` columns.
- `guardian_owner_settings` stores `active_agent_id` per owner.
- `vendor_registration_proofs` does not directly store vault or chain, although its linked challenge does.
- `payment_jobs` already stores chain and vault in the isolated `guardian-jobs` database and is a useful model.
- `identity_requests` is one global rate bucket without an address column; each ME ID lookup may incur a fee.

**Database decision:** the project moves to Cloudflare D1 for every runtime: the hosted app, Workers, local development, tests, and operator CLI scripts. No production code or script opens `node:sqlite` or `.guardian/identity.sqlite`, and `GUARDIAN_STATE_PATH` is removed. About 27 files reference `node:sqlite`, but many are test stand-ins: the `tests/cloudflare-*.test.mjs` files wrap an in-memory `DatabaseSync` as a fake D1. The rest are the Node signer, relayer and jobs role processes, routes that open SQLite directly, and operator scripts (`scripts/lib/enrollment.mjs`, `wallet-queue.mjs`, `deploy.mjs`, `identity-checks.mjs`, and `scripts/prepare-cloudflare-public-config.mjs`). Spikes showed that separate local processes sharing one persisted D1 state fail with `SQLITE_BUSY` at every load tried (76 of 320 writes at full speed across four processes, and 18-26% of operations even at 5 to 20 operations per second per process), so exactly one process may own the local database. The real app cannot join a `wrangler dev` session either: OpenNext embeds `.env` contents into its build output and must only be built through the isolated staging copy (`scripts/cloudflare-stage.mjs`), which is too slow for a development loop, so `next dev` stays the app loop. Local runs therefore use one local D1 service (`npm run guardian:d1`, `web/scripts/local-d1.mjs`) that owns the state. Every other local process (the Next.js app, the signer, relayer and jobs hosts, and the operator scripts) reaches it through a loopback, bearer-token gateway (`web/server/d1/gateway.mjs`) with a D1-compatible client (`createGatewayD1`), with one token per database. Three client processes running 1,350 operations through the gateway, 900 of them at full speed, had 0 errors and an exact final count. Remote operator access goes through Wrangler (decision 8). The Phase 03 key-isolation rule still holds: the signer and relayer hosts keep their keys in their own processes, and the web app never receives them. `wrangler` 4.170.0, `miniflare` and `workerd` are already installed through `@opennextjs/cloudflare` (`wrangler` as a peer dependency), and `tests/arena-*.test.mjs` already run real local D1 through `getPlatformProxy` inside `npm test`. Operator scripts that hold private gate state use a dedicated `guardian-operator` D1 database that no Worker is bound to; scripts that read application data use `guardian-identity`.

The signer worker loads one `GUARDIAN_AGENT_PRIVATE_KEY` from its environment. `payment_relayer_state` has one nonce lane per relayer address, and the relayer cost ceiling is a global environment setting. A stuck transaction can therefore affect other users if they share that relayer. The Phase 05 arena is a separate single-owner deployment with separate workers and data, a hardcoded owner in Wrangler configuration, and a guard against using the production deployment. Multi-tenant work must preserve that isolation.

## Recorded v1 decisions

These decisions are closed for the first multi-user release. Change them only through a written change to this plan.

1. **Vault creation:** a permissionless `GuardianVaultFactory`. The vault owner is always `msg.sender`.
2. **Agent signing:** user-managed external signers. Guardian-managed agent keys are deferred.
3. **Mandates:** the app enforces one active mandate per vault. The contracts do not (see Product model).
4. **Relayer:** one shared relayer address for the v1 beta. Enforce a per-tenant gas budget before a nonce is reserved, and replace or cancel any transaction still unresolved after a fixed timeout (value set in Phase 0). Revisit if a stuck transaction outlasts the timeout or the beta has more than a few active tenants. `GuardianVault.requestPayment` has no `msg.sender` restriction, so a later release can let a tenant's own agent submit its signed request and pay its own gas with no contract change.
5. **Bytecode verification:** trust a known factory. The app accepts a vault only if its `VaultCreated` event was emitted by the pinned factory address, the factory bytecode hash and the vault creation-code hash are pinned in the deployment manifest, and the vault `owner()`, `passportRegistry()` and `supportedAsset()` match the event and an approved registry set. The factory is immutable and has no admin. The factory must not embed the vault creation code: a probe factory that did measured 24,766 bytes of runtime code, 190 over the 24,576-byte limit, while a factory that takes the creation code as calldata, requires its `keccak256` to equal a hash fixed in the factory constructor, appends the constructor arguments and deploys with `CREATE2` measured 1,746 bytes. Importing arbitrary vaults is not supported. The existing live vault is an explicit legacy entry checked against its exact manifest `runtimeHash`. Comparing runtime code with immutable slots masked is deferred. Re-measure size and deployment gas on chain 400 with the real factory.
6. **Registries (amended 2026-12-16: the multisig was dropped; the immutable admin is one dedicated key and the risk is accepted, see `docs/phase0/01-decisions.md` D6; the multisig wording below is superseded):** deploy a new identity and passport registry set for the multi-user release, with a Guardian-controlled 2-of-3 multisig as its immutable admin, held by three independent project operators. No tenant, issuer signer, or relayer key holder controls it alone, and no single personal key may stand in for it. If a suitable multisig cannot be deployed and verified on chain 400, defer the multi-tenant launch instead of substituting a single key. Deploy and verify the multisig first, then deploy `IdentityAttestationRegistry` with its address as the constructor admin. Rotating an issuer, quarantining an epoch and revoking a claim then each need two of the three operators, so Phase 0 must define how they are reached in an incident. Keep the current registries as an explicit legacy entry for historical verification. The app keeps an allowlist of approved registry sets, and a vault must use one. Claim signing moves from the web app claims route into the isolated identity Worker, and the web app holds no issuer key. The live owner migrates by deploying a new vault through the existing "Upgrade the testnet vault" procedure.
7. **Chain and asset:** Meta Earth Hub testnet (chain 400), native MEC only, test funds only. ERC-20 tokens and other chains are deferred until separately qualified.
8. **D1 boundary:** one local D1 service owns the local database state and is the only local process that opens it. The Next.js app, the signer, relayer and jobs hosts, and the operator scripts reach it through the loopback gateway with a per-database token, so a process holding only the jobs token cannot read the identity database. Hosted Workers use Cloudflare D1 bindings directly. `operator` is a separate local-only database on the same service for operator scripts. Local processes never connect to remote D1. Operator access to remote D1 goes through Wrangler (`wrangler d1 execute --remote` and `wrangler d1 migrations apply --remote`) with separate, least-privilege staging and production API tokens held in the operator environment, never in the repository. No script needs programmatic remote access today, so no REST client is built. Confirm which D1 permission levels Cloudflare offers before choosing the token scope.

## Recommended architecture

### On-chain deployment

1. Deploy a new identity and passport registry set for the multi-user release (see Recorded v1 decisions). The current registries stay as a legacy entry for historical verification.
2. Add a `GuardianVaultFactory` that creates vaults with `owner = msg.sender`, the configured registries, and a qualified asset. Do not accept an owner parameter: otherwise a caller could emit a `VaultCreated` event claiming a victim owns a vault they do not control.
3. Emit an indexed `VaultCreated(owner, vault, chainId, asset)` event. The backend and verifier discover vaults from canonical events emitted by a known factory address, using confirmation and reorg handling, rather than trusting a client-supplied address. The chain RPC rejects `eth_getLogs` ranges over 10,000 blocks, so the indexer scans in windows of at most 10,000 blocks from a stored cursor and resumes after restarts.
4. Keep factory creation permissionless and give the factory no owner powers over vaults.
5. Pin compiler inputs and verify the factory by pinned address and bytecode hash. `GuardianVault` embeds owner, passport registry, and supported asset as immutables, so each instance has different runtime bytes. The current one-runtime-hash-per-manifest check in `vault-build.mjs` therefore cannot validate factory-created instances and applies only to the legacy vault. Accept a vault only through the factory-trust rule in the recorded decisions, including the hash-checked creation code that keeps the factory under the EVM deployed-code limit. Check the factory runtime and deployment initcode against the EVM limits with `forge build --sizes`. Reject unknown implementations and unsupported assets in the app.

#### Shared registry trust

The new registry set still makes its operators part of the trust root for every tenant. The identity registry has an immutable admin and one current signer per `issuerId`. Quarantining an `(issuerId, epoch)` suspends every tenant mandate enrolled under that epoch. The admin is the Guardian-controlled 2-of-3 multisig described in the recorded decisions, with three independent operators as signers. None of the signers is a tenant owner wallet, the issuer signer, a relayer key, or the live owner wallet that administers the legacy registries. The issuer key lives only in the isolated identity Worker. Document who holds the admin and issuer keys, how they are rotated, and the impact of quarantine across all tenants before launch.

### Tenant-aware application services

1. Replace the single global expected owner/deployment assumption with an authenticated owner session plus a server-side lookup of that owner's registered vaults.
2. Resolve `(chainId, vaultAddress)` from trusted server state and confirm on-chain that the vault was created by the pinned factory (or is the legacy vault), `vault.owner()` equals the session wallet, and the vault uses an approved registry set.
3. Treat all request fields as untrusted. Never let an agent or browser choose an arbitrary owner, vault, agent ID, asset, nonce, policy version, signer, or relayer destination.
4. Scope every database read/write by owner and vault, and where applicable agent and operation ID. Add database constraints and access checks so one tenant cannot read or mutate another tenant's sessions, jobs, payment operations, invoices, or settings.
5. D1 is the only database, locally and hosted. Implement each tenant change once, in the Worker D1 modules, which run unchanged in every environment (today `cloudflare-signer`, `cloudflare-relayer*` and `cloudflare-job-store`). D1 has no interactive transactions, so use `db.batch([...])` for atomic groups and single guarded statements (`UPDATE ... WHERE status = ...` and check `changes`) for read-then-write steps, as `cloudflare-relayer-store.mjs` does. Keep `guardian-jobs` isolated from `guardian-identity`, as established by migration `0011`; scope rows rather than merging the databases. Keep private invoice content only as long as needed, with an explicit retention policy.
6. Make public verification resolve a verified chain/vault pair. A verifier must show which owner/vault/agent a decision belongs to without exposing private invoice text or sensitive identity data.
7. Rate-limit and budget ME ID lookups per tenant. The current `identity_requests` bucket is global and has no address column, and ME lookups may incur fees. One user must not be able to exhaust the shared budget for everyone.

### Signing and relaying

1. Keep model output separate from signing authority. Validate and display the exact intent before it reaches the signer.
2. Use a user-managed external signer for v1. `web/shared/guardian-client.mjs` supports an injected signer boundary, but the current hosted signer worker reads one `GUARDIAN_AGENT_PRIVATE_KEY` and `web/scripts/second-agent.mjs` submits through the owner API, which signs server-side. Replace that hosted path for multi-user agent requests; do not describe the current second-agent flow as user-managed signing. Guardian should not hold user agent keys in the v1 design. Defer managed keys until a key-management design is reviewed. Do not put user or agent private keys in the model context or general application database.
3. Bind signer requests to an authenticated tenant, registered vault, active mandate, expected chain, request hash, policy version, and short-lived operation record.
4. A shared relayer submits transactions for many tenants (recorded v1 decision). It must only relay validated signed requests and have no owner or policy authority. The current relayer uses one nonce lane per relayer address, so a stuck transaction can block later transactions in that lane; `payment_operations` already tracks replacements and dropped transactions. Enforce per-tenant gas budgets before reserving a nonce, and replace or cancel any unresolved transaction after the defined timeout. The shared lane keeps a bounded cross-tenant blocking risk while a nonce is unresolved.
5. Add per-tenant and global limits for model usage, request volume, relayer gas, and support operations. Provide a stop control and reconciliation before reporting final payment status.

### Owner and agent experience

1. Sign in by connecting a wallet and signing a fresh origin-bound challenge.
2. Check the configured ME ID association and show exactly what that check establishes.
3. Create the owner vault through the factory on the supported chain (chain 400, native MEC in v1). Importing other vaults is not supported.
4. Connect a user-managed agent signer and enroll it with a name and mandate expiry. The app permits one active mandate per vault and revokes the previous one when replacing it, but direct contract calls can create more. Show how the key is held by the user and how the mandate is revoked.
5. Set transaction and daily limits, then approve supplier IDs and payout addresses after showing the full address.
6. Fund the vault and verify the balance from chain state.
7. Connect an invoice model or an external agent. Present proposals for owner review where configured; otherwise rely on the vault's hard policy checks.
8. Show each agent's mandate state, requests, decisions, transfers, and revocation controls separately.
9. Allow the owner to freeze payments and recover funds under the existing recovery rules.

## Delivery phases

### Phase 0a — D1-only platform migration

**Status: implemented** on branch `phase-0a-d1` (12 commits). `npm test` passes 152 tests, the three Anvil integration tests pass (JOB-01 payment acceptance, mandate and gate runner, same-block evidence), and lint, typecheck and the production build pass. The bullets below are the original scope; the notes at the end of this phase record what changed during implementation.

Phase 0 design work can proceed in parallel, but no tenant schema migration starts before this phase exits.

- **Tooling.** Pin `wrangler` as a direct dev dependency instead of relying on the `@opennextjs/cloudflare` peer install, and review the locked `miniflare` and `workerd` versions. CI already runs local D1 through the arena tests under `npm ci --ignore-scripts`; confirm that still holds after pinning. Document local D1 setup, apply `web/migrations` and `web/migrations-jobs` locally through the service (which records them in a `guardian_migrations` table) and remotely with `wrangler d1 migrations apply --remote`, and run local development, the role process hosts and the operator scripts against the local D1 service (`npm run guardian:d1`). Done so far: `wrangler` is pinned, `tests/helpers/d1.mjs` runs real local D1 in tests, the gateway, client, migration applier and local D1 service exist with tests, the local runtime emulation (`web/server/local-runtime.mjs`, `runtime-env.mjs`, opt-in with `GUARDIAN_LOCAL_BINDINGS=1`) and the role hosts exist with tests, and the app serves identity routes through them end to end. Local D1 mode is opt-in until the data import and runbook are done, then it becomes the default.
- **Turn the Node role processes into thin hosts.** Keep `signer-service`, `relayer-service` and `services/jobs/main.mjs` as separate local processes so the web server still never holds the agent or relayer key. Each becomes a loopback host (`web/server/local-worker-host.mjs`, started by `web/scripts/local-worker-host.mjs <signer|relayer|jobs>`) that serves the hosted Worker `fetch` handler unchanged, with an `env` built by `web/server/local-hosts.mjs`: the gateway client for its own database, its own token and key only, and startup checks that fail closed. The relayer host requires the fee ceilings and gas limit and derives its expected address from its key. Then delete the duplicated SQLite logic (`signer-service`, `relayer-service`, `job-store`, `storage`, `worker-http.mjs`). The signer and relayer hosts get the identity token and the jobs host gets only the jobs token. The parity audit found the Cloudflare modules to be the stricter ones. The Node relayer lacks the `GUARDIAN_RELAYER_MAX_COST_WEI` and `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI` ceilings and the nonce-range, lease-expiry and stored-transaction checks, and the jobs logic is already shared in `services/jobs/handler.mjs`. Two things still need confirming: that the shared modules enforce the Node-only startup checks (agent signer and relayer keys must differ from the owner), and whether any client depends on message differences such as "Rate limit exceeded" versus "Rate limited". Re-run the payment scenarios in `tests/integration` against the hosts before deleting the old code, and update the `guardian:*` scripts in `package.json`, the `.env.example` notes, `docs/phase03-release-runbook.md` ("Payment role processes" now starts the D1 service first), and `tests/integration/jobs-native-payments.test.mjs`, which spawns the services.
- **Direct-SQLite code.** Convert the routes and modules that open SQLite directly (`owner/transactions`, `owner/vendor-challenges`, `vendor/proofs`, the identity runtime and `identity/http.mjs`, `verification/receipt`, `verification/runtime`, `owner-state`, `owner-settings`, `payments/storage`) to D1 with `await`. Replace each `BEGIN IMMEDIATE`/`COMMIT` block (`identity/http`, `job-store`, `relayer-service`, `signer-service`) with `batch()` or a single guarded statement. Move inline `CREATE TABLE IF NOT EXISTS` statements into migrations. Before the SQLite path is deleted, import the existing local state (`.guardian/identity.sqlite`, which holds owner sessions, supplier proofs, owner settings and payment operations from the live testnet runs) into the local D1 service, verify per-table row counts, and keep the original file untouched as the rollback copy.
- **Operator CLI scripts.** Move `enrollment.mjs` (`gate_private_state`) and `wallet-queue.mjs` (`gate_transactions`) to the `guardian-operator` D1 database, served by the local D1 service as the `operator` database, backed by its own Wrangler config (for example `web/cloudflare/operator-wrangler.jsonc`) that no Worker uses, with a token held only by the operator scripts. This database is local-only: never create or replicate it remotely, because it holds private gate state that must not leave the operator's machine. Move `deploy.mjs`, `identity-checks.mjs` and `prepare-cloudflare-public-config.mjs` to read `guardian-identity` through the gateway client, because a second process opening the local state directly fails with `SQLITE_BUSY`. Keep private gate state out of `guardian-identity`. Add a root `.wrangler/` entry to `.gitignore` (today only `web/.wrangler/` and `web/cloudflare/.wrangler/` are ignored), treat the local state directory as secret, and keep it out of backups and evidence archives. For hosted data, use Wrangler with separate, least-privilege staging and production API tokens held in the operator environment (see Recorded v1 decisions). Local processes never use remote D1.
- **Tests.** Provide one shared D1 test helper based on the existing `getPlatformProxy` pattern in `tests/arena-*.test.mjs`, which applies the SQL migration files to an in-memory local D1. An in-memory SQLite shim may live only in that helper. Add tests against real local D1 for `batch` atomicity and guarded-statement concurrency, and port the other `node:sqlite` tests to the helper.
- **Concurrency checks.** For every converted transaction (signature save, relayer nonce reservation, job claim, session and challenge consumption), add a test where two concurrent attempts produce exactly one winner.
- **Rollback.** Export `guardian-identity` and `guardian-jobs` (`wrangler d1 export`) before applying any migration, apply locally first, and require a copy-and-verify step for any destructive migration, as migration `0011` did.

**Exit:** no production code or script opens `node:sqlite` or `.guardian/identity.sqlite`, with one documented exception: the one-time importer `web/scripts/import-legacy-sqlite.mjs`, which opens the legacy file read-only because reading it is its whole purpose. In tests, `node:sqlite` is used only to build legacy fixtures for that importer. The signer, relayer and jobs hosts and the app run against the local D1 service with the key-isolation model from the Phase 03 runbook unchanged and no duplicated SQLite logic left; `npm run check` passes in CI; each converted transaction has a passing concurrency test.

**Implementation notes (Phase 0a):**

- **Local topology.** A third spike showed that even at 5 to 20 operations per second, separate processes sharing persisted local D1 state fail with `SQLITE_BUSY` on 18-26% of operations. Running the real app inside `wrangler dev` is ruled out by the OpenNext `.env` embedding rule. The result is one local D1 service (`npm run guardian:d1`) as the only owner of the state, reached through a loopback bearer-token gateway (`web/server/d1/`) with one token per database. Through the gateway, three processes ran 1,350 operations with 0 errors. The app uses emulated bindings (`web/server/runtime-env.mjs`, `local-runtime.mjs`) and runs the same code as hosted. The signer, relayer and jobs role processes run the hosted Worker code unchanged in loopback hosts (`web/scripts/local-worker-host.mjs <role>`), each holding only its own key and database token. The relayer host requires both fee ceilings.
- **Operator database.** `gate_private_state` (generated test role keys) lives in a separate local-only `operator` D1 database whose token only operator scripts hold. Previously it shared one file with the web app. `gate_transactions` (unsigned owner transactions the browser route reads) moved to the identity database as migration `0012`, which is additive and stays empty in hosted deployments.
- **Legacy import.** The importer rehearses against throwaway in-memory D1 with the same migrations, refuses non-empty targets, rejects values D1 cannot hold exactly, verifies per-table row counts and content digests, and checks that the source file is unchanged. The real `.guardian/identity.sqlite` was imported: 12 tables in total, 66 operator rows, 10 jobs rows, and identity rows matching the source. One expired `owner_sessions` row from the earliest schema had no `challenge_id` and no `verified_at`. Nothing could use it, and it was left out with the explicit `--drop-invalid` flag. `identity_requests` (a 60-second rate window) is skipped by design. The SQLite file is untouched and remains the rollback copy.
- **Behavior differences from the old Node path, accepted as the hosted behavior.** After a restart, the relayer finds an already-broadcast transaction on chain and reports `submitted` instead of leaving it `submission-unknown`. A payment requested while another relayer nonce is unresolved is still refused with no signature broadcast and no nonce reserved. It now gets the generic 400 "check operation status" message, without the nonce-specific 409 message and `status_detail` the old local route returned. The hosted deployment has always behaved this way; restoring the specific message is a small hosted owner-route change, outside this migration. JOB-01 evidence was re-recorded with these values.
- **Removed.** 3,378 lines: the Node signer, relayer and jobs services, `worker-http`, `worker-config`, the SQLite storage, job store, owner settings, and the Node identity handler and challenges, plus every SQLite fallback branch. `GUARDIAN_STATE_PATH` no longer exists. The deleted modules' tests were ported to the hosted modules on real D1, and two coverage gaps were filled: owner-scoped job status merging and concurrent reservation winners.

### Phase 0 — Tenant and contract design

- Inventory every use of `GUARDIAN_EXPECTED_OWNER`, deployment profile, active agent setting, signer config, and owner-keyed table.
- Establish the admin multisig on chain 400. A check of `eth_getCode` found no Safe contracts (1.3.0 or 1.4.1 singleton and proxy factory), no Safe singleton factory, and no deterministic deployer on the chain. The plan therefore has to deploy the multisig contracts itself: deploy the Safe singleton and proxy factory from a normal deployer key, verify their runtime bytecode hashes against the official Safe release artifacts, create the 2-of-3 Safe, and confirm its owners and threshold on-chain. Hosted Safe interfaces may not support chain 400, so provide and test signing tooling that the three operators can use. If this cannot be done and verified, defer the multi-tenant launch, as the recorded decision requires.
- Confirm the recorded v1 decisions and set their open parameters: the relayer replacement timeout and per-tenant gas budget, the measured size and deployment gas of the hash-checked factory, the multisig deployment and on-chain verification on chain 400, the identities of the three operators and the incident procedure for reaching two of them, the issuer key custody, and the Cloudflare API token scope.
- Define migration of the existing live owner into the first tenant: deploy a new vault from the factory under the new registry set using the "Upgrade the testnet vault" procedure, keep the old manifest (`deployments/live-me*.json`) as the legacy entry, and migrate existing D1 rows. Plan schema changes to add `chain_id`, `vault_address`, and `agent_id` to `payment_operations`; replace owner-wide `active_agent_id` with per-vault selection; and add vault and chain to vendor registration proof records.
- Define tenant keys and data retention rules. Threat-model cross-tenant access and signer confused-deputy attacks.
- Document registry admin and issuer key custody, rotation, and tenant-wide quarantine effects for the new registry set.
- Write architecture decisions and deployment/migration procedure before changing hosted behavior.

**Exit:** architecture decisions approved internally; each tenant-owned resource has a defined authorization key and server-side lookup path; the open parameters of the recorded v1 decisions are set; a 2-of-3 multisig is confirmed deployable and verifiable on chain 400 (otherwise the multi-tenant launch is deferred).

### Phase 1 — On-chain vault creation and discovery

- Implement and verify the factory deployment flow.
- Deploy and verify the 2-of-3 admin multisig, then deploy `IdentityAttestationRegistry` with it as the immutable admin and `AgentPassportRegistry` against it. Register the issuer through a multisig transaction, and add the approved-registry allowlist and the legacy entry.
- Add vault discovery and registration from canonical chain events. Scan in windows of at most 10,000 blocks from a stored cursor (the RPC limit), and confirm that filtering on the indexed `vault` topic works on chain 400.
- Verify owner, registries, asset, bytecode, and chain before adding a vault to a user's account.
- Extend the wallet-free verifier to accept and validate a vault address as input. Resolving the vault from receipt logs is Phase 2.

**Exit:** at contract level, using direct wallet calls and no app APIs, two independent test wallets create separate vaults through the factory. Each can configure and recover only its own vault. Wrong-owner and wrong-implementation attempts fail, and event discovery finds both vaults.

### Phase 2 — Tenant-safe identity and data model

- Authenticate wallet sessions without a global expected-owner allowlist.
- Move claim signing from the web app claims route into the isolated identity Worker, and remove `GUARDIAN_ISSUER_PRIVATE_KEY` from the web environment.
- Add owner/vault membership records derived from chain state.
- Replace each `GUARDIAN_EXPECTED_OWNER` comparison in owner routes and workers with a vault membership lookup. Keep `owner_sessions` keyed by wallet address.
- Migrate payment jobs, payment operations, settings, and audit records to explicit owner+vault scoping.
- Add tenant isolation checks to every API and background worker path.
- Keep identity claims and private vendor/invoice proofs out of public records.
- Make `/api/verify/decisions/[txHash]` resolve the vault from the receipt log and check it against factory events, rather than using one configured deployment. Agent IDs are global in the passport registry, so `/api/verify/mandates/[agentId]` must return the mandate's owner and vault as well.
- Extend `tests/job-route-auth.test.mjs` and other isolation tests with cross-tenant negative cases. Preserve `tests/arena-isolation.test.mjs` unchanged and passing.

**Exit:** two owners can use the same staging deployment at once; each can only read their own data and operate their own vault; cross-tenant negative cases are recorded; the verifier resolves each vault from chain evidence.

### Phase 3 — Per-agent signing and payment routing

- Enforce the one-active-agent rule in the app by checking on-chain mandate state before enrollment and payment preparation. This is not an on-chain guarantee: direct enrollment can create another active mandate. The UI and verifier must enumerate and show every active mandate for a vault, not just the app-selected agent. The registry has no per-vault index, so list mandates from `AgentRegistered` logs filtered by the indexed `vault` topic, then read `getMandate` for revoked and expiry state. This uses the same event indexer as Phase 1 vault discovery. Surface unexpected additional mandates and require the owner to revoke them before the app proceeds. On-chain exclusivity would require a registry change, such as an `activeAgent[vault]` mapping, and is deferred.
- Replace the owner-wide `active_agent_id` setting with a per-vault selection. Multiple concurrent mandates with independent spending limits require per-mandate contract caps first.
- Bind agent enrollment, signing, relaying, revocation, and payment lookup to owner+vault+agent.
- Verify that the user-managed signer and relayer cannot edit vault policy.
- Directly enroll a second active mandate on-chain, outside the app, and verify the app detects and displays both mandates. Block the app-managed signing/submission flow until the extra mandate is revoked, and clearly explain that a direct contract request from that mandate can still pass while it remains active.
- Exercise payment, denial, freeze, revoke, replace, retry, and recovery for two tenants.

**Exit:** an agent enrolled in vault A cannot request against vault B; replacing an agent revokes the old mandate in the same transaction and requests using its old signed intents are denied; revocation does not affect owner recovery; transaction receipts reconcile to the correct tenant.

### Phase 4 — Multi-user beta

- Add user onboarding, vault creation/import, supplier setup, funding guidance, agent integration instructions, and account recovery support.
- Add operational monitoring, rate limits, per-tenant budgets, privacy controls, incident and key-rotation runbooks.
- Run a limited beta with test assets only. Collect usability feedback and independently review tenant boundaries and on-chain deployment claims.

**Exit:** new users complete onboarding without operator edits to environment variables; privacy-safe records and live testnet evidence support every product claim.

### Phase 5 — External agent interface

- Publish a versioned HTTP API and/or MCP server only after the tenant-aware authorization model is stable.
- Give agents scoped credentials that identify the owner, vault, and enrolled agent, with revoke/rotate controls.
- Expose proposal preparation, payment request submission, status, and receipt verification as separate capabilities. Do not expose owner administration to agent credentials.
- Apply the same schema, signer boundary, rate limits, spending policy, and receipt reconciliation as the web UI.

**Exit:** a separately implemented agent can integrate from documented instructions and cannot exceed the permissions of its on-chain mandate.

## Estimates, ownership and cutover

The estimates are rough planning ranges for one engineer who knows the codebase. They are not validated and must be confirmed in Phase 0. Owners are roles; name the people before Phase 0a starts.

| Phase | Rough estimate | Owner role |
| --- | --- | --- |
| 0a D1-only platform migration | 3-5 weeks | Platform engineer |
| 0 Design, decisions, multisig | 2-3 weeks, plus operator availability | Tech lead and the three multisig operators |
| 1 Factory, registries, indexer | 3-4 weeks, plus an independent contract review before exit | Contract engineer |
| 2 Tenant-safe data model | 4-6 weeks | Backend engineer |
| 3 Per-agent signing and routing | 3-4 weeks | Backend engineer |
| 4 Multi-user beta | 4-6 weeks | Product owner and tech lead |
| 5 External agent interface | 3-4 weeks | Backend engineer |

The hosted deployment already runs the Cloudflare modules on D1, so Phase 0a production risk is limited to changes in those shared modules and to the migrations folder. Use this sequence for any change that touches production data, including Phase 0a module changes, the Phase 2 tenant schema changes and the first-tenant migration:

1. Reconcile all pending payment operations and pause new ones, as the vault upgrade runbook does.
2. Export `guardian-identity` and `guardian-jobs` with `wrangler d1 export`, store the exports offline, and record per-table row counts.
3. Apply the migrations locally and in staging, then run the full test suite and the payment scenarios on staging.
4. Apply additive migrations (new tables and columns) to production first. Run no destructive migration without a copy-and-verify step.
5. Deploy the Workers with the same public interfaces, then run health checks, one synthetic payment, and a verifier lookup.
6. Roll back by redeploying the previous Worker versions. Because the schema changes are additive, the old code keeps working. Restore from the export only if data is damaged.
7. Re-enable payments and compare row counts with the pre-change record.

## Release acceptance checklist

- Two or more owners can onboard without changing server environment variables between them.
- Each owner can discover and manage their own vault; all owner-only writes are checked against on-chain ownership.
- The identity registry `admin()` equals the verified 2-of-3 multisig. Its three signers are distinct project operators, and none is a tenant owner, issuer signer or relayer key holder.
- Tenant A cannot read or alter tenant B's sessions, invoices, proposals, settings, signatures, jobs, or receipts through any API or worker.
- Every agent is explicitly enrolled for a vault, and all payment requests are bound to chain, vault, owner, agent, nonce, destination, amount, and current policy.
- The owner UI and verifier enumerate all active mandates for each vault and distinguish the app-selected mandate from the complete on-chain state.
- The Phase 05 arena stays isolated from tenant deployments and its isolation tests pass.
- Identity lookup cost is budgeted per tenant. Relayer gas budgets are bounded per tenant. With per-tenant relayer addresses, a stuck transaction for one tenant does not block another. With a shared lane, the blocking window is bounded by the documented timeout and replacement handling.
- Signing keys remain outside model prompts and general application storage; revocation and rotation are operable.
- Freeze and owner recovery work independently for each vault.
- Verifier links show authentic decision-time evidence and no private invoice or raw identity data.
- Two-tenant integration runs cover allowed payment, policy denial, wrong vault, revoked agent, service outage, duplicate/retry, freeze, and recovery.
- No production code or script uses `node:sqlite`, apart from the documented read-only legacy importer. Local, CI, operator, and hosted runs use D1, and tenant-isolation tests run against local D1.
- Deployment bytecode, supported assets, costs, rate limits, data retention, and operational ownership are documented before any production-funds claim.

## Out of scope for the first multi-user release

- Custody of user agent keys without a reviewed key-management design.
- Production customer funds before independent contract and operational review.
- Open-ended model tools, shell access, or agent authority to change suppliers or policy.
- Cross-chain vaults, ERC-20 vaults and other chains until separately qualified, automatic vendor rotation, shared business accounts, and arbitrary token support.
- Public MCP access before authenticated tenant scoping and rate controls are proven.
- On-chain enforcement of one active agent mandate per vault; this requires a registry change such as an `activeAgent[vault]` mapping. Multiple concurrent mandates with independent spending limits also require per-mandate contract caps.
- Guardian-managed per-agent signing keys.
- Keeping a separate SQLite runtime or local-file state for any application or operator script. D1 is the only supported database.
