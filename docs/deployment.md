# Deployment

How Guardian runs on Cloudflare, how to release it, and what has been released. This page replaces the earlier per-phase rollout notes. Version IDs and restore points from them are kept in [Release history](#release-history).

Nothing here deploys by itself. Every command that changes Cloudflare is run by an operator, one step at a time.

## Environments

| | Production | Staging |
| --- | --- | --- |
| App | `guardian-verifier` (`https://guardian-verifier.abbasbhp787.workers.dev`) | `guardian-verifier-staging` (`https://guardian-verifier-staging.abbasbhp787.workers.dev`) |
| Identity Worker | `guardian-phase3-identity` | `guardian-identity-staging` |
| Payment signer | `guardian-payment-signer` | `guardian-payment-signer-staging` |
| Payment relayer | `guardian-payment-relayer` | `guardian-payment-relayer-staging` |
| Payment jobs (model) | `guardian-payment-jobs` | `guardian-payment-jobs-staging` |
| Ops (cron) | `guardian-ops` | `guardian-ops-staging` |
| Arena Workers | `guardian-arena-identity`, `guardian-arena-payment-signer`, `guardian-arena-payment-relayer`, `guardian-arena-reconciler` | not deployed |
| D1 | `guardian-identity`, `guardian-jobs` | `guardian-identity-staging` (`975f47c8-6bfb-4607-a027-5673ed472371`), `guardian-jobs-staging` (`b015f52d-45d2-4d08-b05a-68f3c010e8c3`) |

Staging runs in the same Cloudflare account as production, under separate names. This departs from decision D8 in [`design/decisions.md`](design/decisions.md), which asked for separate accounts. `scripts/prepare-cloudflare-staging.mjs` renames every Worker and database and refuses to write a config that still names a production Worker or database ID.

Staging differences:

- The arena is not deployed.
- The signer and relayer use their own keys, not the production ones. The staging relayer must hold test MEC for staging payments to run.
- The jobs Worker has no Groq key, so invoice proposals are unavailable.

Worker configs are in `web/cloudflare/*-wrangler.jsonc`. The app config is `web/wrangler.jsonc`. All private Workers have no public route. Only `guardian-ops` and `guardian-arena-reconciler` have cron triggers (`*/5 * * * *`). The Workers Free plan allows five cron triggers per account.

Production limits (public variables): 250000000000000 base units per payment, 10 payment operations per vault per UTC day, relayer gas limit 500000. Relayer gas budgets default to 3e10 wei per vault and 1e12 wei for the platform per UTC day, set with `GUARDIAN_RELAYER_TENANT_DAILY_WEI` and `GUARDIAN_RELAYER_GLOBAL_DAILY_WEI` on the relayer Worker. Staging uses 1000000000000 base units per payment, gas limit 700000, a cost ceiling of 7e9 wei and 7e10 wei per vault per day. A payment held for owner review used 457,589 gas in a local run, so keep `GUARDIAN_RELAYER_GAS_LIMIT` well above that (production's 500000 leaves about 9%). When you raise it, raise `GUARDIAN_RELAYER_MAX_COST_WEI` (gas limit times `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI`), the per-vault daily budget and `GUARDIAN_ALERT_RELAYER_MIN_WEI` (ten relays) with it.

## Isolated staged build

Never run OpenNext against the working tree. OpenNext embeds the contents of application and monorepo `.env` files into its output.

```powershell
node scripts/cloudflare-stage.mjs
```

The command copies Git-tracked, non-ignored sources into a new temporary directory, installs dependencies there from the lockfile with lifecycle scripts disabled, and runs OpenNext from that copy. It needs network access to the npm registry and does not deploy. The build gets a restricted environment and no `.env` files, local databases or credentials. OpenNext's generated environment module must contain only empty exports, otherwise the command fails.

Only deploy a build from a run that finished successfully, using the printed stage directory. Never copy a failed or unverified build to Cloudflare. Remove the stage directory when you are done.

## Prepare scripts

| Order | Script | What it does |
| --- | --- | --- |
| 1 | `node scripts/prepare-cloudflare-public-config.mjs` | Writes `.guardian/cloudflare-public-config.json` (public values only; private ME ID evidence is checked locally and never copied). |
| 2 | `node scripts/cloudflare-stage.mjs` | Builds the isolated stage (above). |
| 3 | `node --env-file-if-exists=.env scripts/prepare-cloudflare-release.mjs <stage>` | Copies verified public values and the numeric payment limits into the staged Wrangler configs. With `GUARDIAN_PLATFORM_JSON` in the public config it builds a multi-tenant release: no pinned owner, platform manifest on the app and Workers, signing variables on the identity Worker. `GUARDIAN_PUBLIC_CONFIG_PATH` selects another public config. It does not provision secrets or deploy. |
| 4 (staging) | `node scripts/prepare-cloudflare-staging.mjs <stage> <staging-identity-db-id> <staging-jobs-db-id>` | Renames every Worker and database for staging. Run it after step 3. |
| optional | `node scripts/prepare-cloudflare-arena.mjs <stage> [--owner-acceptance]` | Arena bindings. `--owner-acceptance` enables live bindings for the app and arena Workers while the app enforces the owner session and the public-release flag stays false. |

The release script takes `GUARDIAN_MODEL_ID` for the jobs Worker from `evidence/model/groq-qualification.json`.

## App-only release

Use this when only the app changed: no Worker code, no migration, no secret.

1. Run the checks: `npm run check`, `npm run test:integration`.
2. Build in isolation: `node scripts/cloudflare-stage.mjs`. Confirm the environment check passed.
3. `node --env-file-if-exists=.env scripts/prepare-cloudflare-release.mjs <stage>`.
4. For staging: set `GUARDIAN_PUBLIC_CONFIG_PATH=".guardian/cloudflare-public-config-staging.json"` and the staging limits, rebuild or copy the stage, then `node scripts/prepare-cloudflare-staging.mjs <stage> <staging-identity-db-id> <staging-jobs-db-id>`. Use a separate stage directory per environment.
5. Compare the new version's variables, service bindings, secrets and D1 binding with the previous deployed version. They should be identical unless the change is meant to alter them.
6. Deploy staging: `npx wrangler deploy -c <stage>/web/wrangler.jsonc` (run from the stage directory).
7. Check staging: `/`, `/verify`, `/owner`, `/arena`, `/arena/deploy` and a decision page return 200 with their titles; `/api/vault-factory` returns 200; the owner and agent APIs return 401 without credentials.
8. Deploy production the same way and repeat the checks.
9. Record both version IDs and the previous ones in [Release history](#release-history).
10. Roll back with `npx wrangler rollback <previous-version-id>` for the app. Schema changes are additive, so the previous version keeps working.

## Full release

Use this when Workers, migrations or secrets change.

1. Take a D1 restore point: note the Time Travel bookmark of `guardian-identity` (and `guardian-jobs` if it changes). Optionally also `wrangler d1 export`, stored offline. Exports contain private ME ID evidence, so never put them in the repository.
2. Apply migrations to staging first, with the test suites and a live payment scenario.
3. Apply migrations to production: `npx wrangler d1 migrations apply guardian-identity --remote -c web/wrangler.jsonc`. All migrations so far (`web/migrations/0001` to `0024`) only add tables, columns and indexes, so the previous code keeps working. Jobs migrations are in `web/migrations-jobs/`.
4. Deploy in this order, because service bindings name their targets: identity Worker, jobs Worker, signer, relayer, ops Worker, then the app. Deploy `guardian-arena-identity` before the app if the arena changed.
5. Check each Worker (no public route) through the app: ME ID check, a model proposal, a small payment, the verifier.
6. Record version IDs and bookmarks in [Release history](#release-history).

Roll back each Worker with `npx wrangler rollback`. Restore D1 only if data is damaged, with Time Travel (see [`operations/incident-runbook.md`](operations/incident-runbook.md)).

Use a short-lived D1 Edit token only for the migration window. D1 tokens cover the whole account, so revoke it afterwards.

## Secrets

Secrets live only in Cloudflare secrets. Never in Wrangler `vars`, a build file, source code or a document. The staging check cannot detect every embedded secret, so review the staged configs before deploying.

| Secret | Lives on |
| --- | --- |
| `GUARDIAN_ISSUER_PRIVATE_KEY` | `guardian-phase3-identity` only |
| `GUARDIAN_AGENT_PRIVATE_KEY` | `guardian-payment-signer` only (original demo vault) |
| `GUARDIAN_RELAYER_PRIVATE_KEY` | `guardian-payment-relayer` only |
| `GROQ_API_KEY` | `guardian-payment-jobs` only |
| `GUARDIAN_IDENTITY_SERVICE_TOKEN`, `GUARDIAN_SIGNER_SERVICE_TOKEN`, `GUARDIAN_RELAYER_SERVICE_TOKEN`, `GUARDIAN_JOBS_SERVICE_TOKEN` | The matching private Worker and the app. Each pair has its own value. `guardian-ops` also holds the relayer and jobs tokens. |
| `GUARDIAN_ALERT_WEBHOOK_URL` | `guardian-ops` (optional) |
| Arena keys and tokens | Arena Workers and the app. See the table below and [`operations/key-rotation-runbook.md`](operations/key-rotation-runbook.md). |
| `TURNSTILE_SECRET` | The app (arena sign-up only) |

The registry admin key is held offline and is not a Cloudflare secret. The owner's wallet key and every agent key never reach Guardian.

Before any release, inspect Worker routes and preview settings, and confirm each private Worker has no public route.

## Payment recovery

Rules for operators and for anyone writing a client:

- The relayer permits one unconfirmed signed transaction at a time. Poll the previous payment until its canonical receipt is confirmed before starting the next.
- If a broadcast is uncertain or dropped, retry the original operation. It rebroadcasts the same signed transaction at the same sender nonce, so a lost HTTP response cannot create a second payment.
- A mined transaction from the same relayer nonce with the same request digest counts as a fee replacement of that operation.
- A different call at that nonce ends the operation as `replaced`. That blocks later payments until an operator investigates. Do not clear its state or reuse the nonce without checking the canonical chain.
- `dropped` means the RPC supports `txpool_content`, no transaction for that sender and nonce is in its pool, the pending nonce has not passed it, and the operation has been absent for at least two minutes. Without pool data the operation stays `submission-unknown`. Do not create a second operation until the original nonce is reconciled.
- A transaction still unmined 120 seconds after its intent deadline is cancelled by a zero-value self-transfer on the same nonce at a fee at least 12.5% higher. By then the vault would deny the intent anyway (`INTENT_EXPIRED`). The operation ends as `cancelled`, which no longer blocks the lane.
- The signer receives only an operation ID and owner address. It loads the stored intent, checks its digest, chain, prepared block, mandate signer and request ceiling, and stores the signature before replying.

If the ME RPC returns HTTP 403 to a Worker, check the User-Agent header first. It returned 403 on 2026-12-14 until Workers sent `User-Agent: Mozilla/5.0 GuardianVerifier/1.0`. From 2026-12-17 16:00 UTC the ME testnet endpoints (`*.explorer-testnet.me`) also returned 403 to requests from Cloudflare Workers regardless of headers. The same endpoints answered from outside Cloudflare. The public verifier pages work around this by reading the chain in the visitor's browser. Payments, ME ID lookups and the ops monitor still run in Workers. This document does not record whether the block has been lifted.

## Model jobs

`guardian-payment-jobs` runs model proposals. The app reaches it only through the `GUARDIAN_JOBS` service binding. It stores jobs in `guardian-jobs` (`web/migrations-jobs/0001_payment_jobs.sql`) and has no binding to `guardian-identity`. Migration `0011_isolate_payment_jobs.sql` removed the legacy jobs table from `guardian-identity` after copying it. The Worker needs no RPC, so proposals keep working during an RPC outage. The payment request that follows still needs the RPC. Deploy the jobs Worker before the app.

`qualify-groq.mjs` records model qualification in `evidence/model/`. Invoice text sent to the Worker is limited to 3,500 bytes.

## Arena (closed)

The arena is built and deployed but closed. Public writes stay off.

- State lives in `guardian-identity` (migrations `0006` to `0010`). The D1 control row decides admission. Keep it closed until acceptance is complete.
- Arena vault: `0x086b5B85C31fAD04b6F79b3C73D8568408e52aBC` on chain 400, recorded in `deployments/arena.json`. Its review threshold must stay 0.
- Isolated Workers: `guardian-arena-identity` (arena issuer key, signs only for the configured arena owner and registry), `guardian-arena-payment-signer`, `guardian-arena-payment-relayer`, `guardian-arena-reconciler` (every 5 minutes). Their keys are not the production keys.
- App variables: `GUARDIAN_ARENA_CHAIN_ID=400`, `GUARDIAN_ARENA_RPC_URL`, `GUARDIAN_ARENA_DEPLOYMENT_JSON`, `GUARDIAN_ARENA_OWNER`, `GUARDIAN_ARENA_AGENT_ID`, `GUARDIAN_ARENA_AGENT_SIGNER`, `GUARDIAN_ARENA_RELAYER_ADDRESS`, `GUARDIAN_ARENA_PAYEE_ID`, the five `GUARDIAN_ARENA_MAX_*` budget variables, `GUARDIAN_ARENA_GAS_LIMIT`. The arena signer and relayer need matching public values plus the generic payment context (`EXPECTED_EVM_CHAIN_ID`, `EVM_RPC_URL`, `GUARDIAN_EXPECTED_OWNER`, `GUARDIAN_DEPLOYMENT_JSON`) pointed at the arena, never at production. Both also need `GUARDIAN_EXPECTED_RELAYER_ADDRESS`, `GUARDIAN_RELAYER_GAS_LIMIT`, `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI`, `GUARDIAN_RELAYER_MAX_COST_WEI` and `GUARDIAN_PRODUCTION_DEPLOYMENT_JSON` (so the wrapper can enforce vault separation).
- Anti-abuse settings: `GUARDIAN_ARENA_IP_HASH_SALT`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, `GUARDIAN_ARENA_TURNSTILE_HOSTNAMES`. The route checks Turnstile success, action and hostname before creating a session.
- Flags: `GUARDIAN_ARENA_LIVE_RELEASE_ENABLED` may be true only with the owner-only acceptance gate on and `GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED=false`. Otherwise keep it false.
- Budgets: 20 model calls per UTC day for the arena, 10 more reserved for owner demos, one concurrent model call, 30 submissions per UTC day, 3,500 bytes of input (`evidence/arena-operations.json`). Unknown provider usage stays reserved until an operator records it through `/api/arena/operator/model-usage`.
- The stop endpoint closes D1 admission, and the signer and relayer check it before each request. In-flight transactions can still settle. The reconciler records only canonical confirmed decisions.
- Evidence of the closed-state checks, one executed arena payment, a freeze, a recovery and an unfreeze: `evidence/arena-acceptance-live.json`.

## Replacing a vault

Vaults are immutable. A new build only applies to newly created vaults. To move to a new vault:

1. `forge build --root contracts` and `node web/scripts/export-abi.mjs`.
2. Deploy and verify the new vault. For the original-style single vault use `node --env-file-if-exists=.env web/scripts/deploy-core.mjs`, which writes a new manifest. For platform vaults the owner calls `createVault` on the factory (**Create vault** in the console).
3. The new vault starts empty. Re-enroll the agent, create fresh supplier proofs bound to the new vault, set caps and fund it.
4. Reconcile pending operations on the old vault. Recover its funds with the owner's `recover`, verify that receipt, then deposit into the new vault. Record both addresses.

Payee approval binds the previous inactive payee version and an exclusive proof deadline. An approval signed before a payee state change, or mined at or after its deadline, reverts.

## Release history

Version IDs are shortened where the earlier notes shortened them. "Previous" is the version to roll back to.

| Date (UTC) | What changed | Version IDs | Rollback |
| --- | --- | --- | --- |
| 2026-12-11 to 2026-12-14 | Arena Workers deployed (closed, owner-only acceptance window opened, one live arena payment confirmed, freeze, recovery, unfreeze). Migration `0010` after a protected D1 backup. Latest versions in this series: app `8afb377a-c44b-4810-9ada-15b5f47b9ed8`, jobs `cb43ac75-4713-4146-8097-0af70c582509`, arena signer `09a1ecb2-eb09-4e00-b24d-4e575c534f03`, arena relayer `eecc3221-dbe1-49df-85ef-eb1162cb8b72`, arena reconciler `82abdf58-3564-48a8-a216-909fe6fcc4f9`. | as listed | Superseded by later releases. |
| 2026-12-16 | Registry set-1 and factory recorded (`deployments/platform-live-me.json`). Issuer `0xD37183Af82A1F6b216e49bA9d325a638ec4AE5e0` registered on set-1 with `rotateIssuer` (tx `0xf7ebee0a8190ce22bafbd341df83fb11220f178021eff9770d2a3017657c238c`; this hash is not in `evidence/`). Migrations `0013` to `0017` on production. Staging created. | Restore point `000002cf-00000000-00005143-dfcbc0718c3b4e33877d64b26953e273` | Additive migrations; the old code ignores the new tables. |
| 2026-12-17 | Multi-user release. Migrations `0018` to `0022`. Issuer key moved to the identity Worker and deleted from the app. `guardian-ops` added. | Restore point `0000038e-00000000-00005144-bf988d3f1d4c2f2a9d3e5e5daedd9216`. Identity `438f11ab…`, signer `a35e4570…`, relayer `920e0954…`, jobs `77ec994d…`, ops `78c5c3cb…`, app `808c6903…` | `wrangler rollback` per Worker. |
| 2026-12-17 | Agent API v1 and credentials. Migration `0023`. Staging redeployed from the same commit. | Restore point `000003ab-00000000-00005144-1824ae202ab41da47275d289694401ad`. Production: identity `c81d5640…`, signer `e5c1beea…`, relayer `bf8d9f95…`, jobs `7eca2294…`, ops `6414a856…`, app `0a126c7a…`. Staging: app `3f23c5fd…`, identity `ddcdf12f…`, signer `c40bb82f…`, relayer `e8f2d229…`, jobs `659e5111…`, ops `cbc5f52e…` | `wrangler rollback` per Worker. |
| 2026-12-17 | `guardian-agent-mcp@1.0.0` published on npm. | npm package | A published version cannot be replaced. Use 1.0.1 or later. |
| 2026-12-17 | App only: verifier marks the selected mandate. | Production app `9badb598…`. Staging app `1fe9488e…`. | Previous app version. |
| 2026-12-17 | App only: UI fixes (titles, typo, back links, arena deploy page shows "unavailable", `keep_names: false`). Same 37 variables, 7 services, 12 secrets and D1 binding as the previous version. | Production `3c0d49a6…` (previous `9badb598…`). Staging `854d1d0a…` (previous `1fe9488e…`). | `wrangler rollback` to the previous IDs. |
| 2026-12-18 | App only: verifier reads the chain in the browser when the Worker RPC read fails. Not checked at that release: anything that reads the chain from Workers. | Production `7f145778…` (previous `3c0d49a6…`). Staging `005dcaa9…`. | `wrangler rollback` to `3c0d49a6…`. |
| 2026-12-18 | Release hardening (commit `5d7525e`): arena issuer key in its own Worker, IPv6 rate-limit grouping, security headers, stricter MCP intent checks, audit gate in CI. | Not recorded in the repository. | Not recorded. |
| 2026-12-19 | App only: UI redesign (shared header, landing page, `/demo`, tabbed owner console, simpler forms), invoice upload with in-browser reading and OCR (self-hosted files under `/ocr`), explanations on the verifier pages, closed-arena notice, repository cleanup. Two isolated stages, each with the environment check passed. Compared with the live versions before deploying: production has the same 37 variables, 8 services, 12 secrets and D1 binding; staging has the same 17 variables, 4 services, 4 secrets and D1 binding, and its per-payment limit stayed at 1000000000000 base units. No Worker other than the app, no migration and no secret changed. Checked after each deploy (27 checks): pages and titles, `/ocr` files, `/api/vault-factory`, owner and agent API refusals without credentials, a decision read from the chain, no console errors, no horizontal scroll at 375 px. | Production `474bc2ce-aaa5-41a2-a0a2-8b4a83ad7e16`. Staging `66b0eeb9-3dd4-4988-bd27-c5ef5306b3ce`. | Production previous `d0c125a5-84d1-437a-8d4a-7567dfdfb13c`. Staging previous `8f6d2c52-29c9-4422-a836-017b97e936d1`. `npx wrangler rollback <id>`. |
| 2026-12-19 | Full release (commit `909608c`): held payments record and verify their paying transaction, `held-declined` and `held-expired` statuses, monitor ignores holds, verifier accepts `finalizeHeld`, demo simulation, plainer owner console. Migration `0024` (`settlement_tx_hash`) on production and staging. Identity Worker unchanged and not redeployed; arena Workers not redeployed (their vault's review threshold stays 0, so holds cannot occur there). Production configs matched the live versions exactly (variables, services, D1, cron). Staging differs only in the intended relayer gas settings (gas limit 700000, cost ceiling 7e9, 7e10 wei per vault per day) and `GUARDIAN_ALERT_RELAYER_MIN_WEI=70000000000` on ops. Checked after each deploy: pages and titles, the demo simulation, `/api/vault-factory`, owner and agent API refusals without credentials, a decision read; on production also no console errors and no horizontal scroll at 360 px. Not run: a live payment on staging. | Restore points: production `00000620-00000000-00005146-a090cb118677bc99fb673eb7be02a5cb`, staging `0000032c-00000000-00005146-d2903d771b74b7772a547dd3c6c60f7c`. Production: jobs `05fdedb2-454b-4817-a390-325f89189773`, signer `33c8a942-c702-41cb-8829-f59d1fb367ff`, relayer `5e4b1653-8317-4908-a27e-790b54dcd385`, ops `4df3494f-8c76-418e-87ee-e130ede3eddf`, app `3b4509a5-04b2-4a29-b6e6-56462b5251de`. Staging: jobs `36fe98fe-66a3-4097-a2da-f4d38ba22aaf`, signer `08e2f281-475b-4c08-a5cb-712d323cc7aa`, relayer `8dcb2bdc-d85c-45ff-8a41-de8b8afab2a0`, ops `132b67c0-e2ca-4740-bd68-b998a9dd6802`, app `2f9df4ab-5781-495d-bbb6-6175c5489b6a`. | Production previous: jobs `7eca2294-0890-415b-b2bd-33eee237f0f3`, signer `e5c1beea-1801-4c8b-a67c-cbd9aa8b0d1d`, relayer `bf8d9f95-a005-4f0b-bee9-d46414398a55`, ops `6414a856-bced-4bc4-bbe9-2d9b7fb2d11c`, app `474bc2ce-aaa5-41a2-a0a2-8b4a83ad7e16`. Staging previous: jobs `659e5111-af4c-46ee-8b61-18c49bdadd67`, signer `c40bb82f-cbb9-4a55-b03e-dd421d66d8a6`, relayer `e8f2d229-b547-4916-98cc-eabf2368ffe4`, ops `cbc5f52e-7fb0-47e8-939b-12c83f7b2ef5`, app `66b0eeb9-3dd4-4988-bd27-c5ef5306b3ce`. `npx wrangler rollback <id> --name <worker>`; the migration is additive, so previous versions keep working. |
| 2026-12-19 | App only (commit `336c35e`): `GET /api/v1/agent/pending-signatures` (owner-prepared payments reach the agent with nothing to copy), the ME ID enrollment section on `/demo` (a live read-only call shows the registry refusing a claim not signed by Guardian's issuer), the spending-limit comparison on the landing page. Configs matched the live versions exactly. Checked: the 14 release checks on both, `pending-signatures` answers 401 without a credential, and on production the new sections render. | Production `dfdcaac0-080a-423e-905e-2e38a8faab77`. Staging `9c7eaca9-13f6-47d3-a2f0-419a3e3a87f4`. | Production previous `3b4509a5-04b2-4a29-b6e6-56462b5251de`. Staging previous `2f9df4ab-5781-495d-bbb6-6175c5489b6a`. |
| 2026-12-19 | App only (commit `d6c6895`): `/demo` shows the external MCP agent run recorded on production with the previous version (`evidence/external-mcp-agent/`). Configs matched the live versions exactly. Checked: the 14 release checks on both; on production in a 360 px browser, every demo section, the live enrollment refusal (`InvalidClaim`), no horizontal scroll and no console errors. | Production `a2c5a2ee-e664-4eb4-b195-285f8aaf14e2`. Staging `0f58189c-ce44-4daa-a3f9-e6cdb531240d`. | Production previous `dfdcaac0-080a-423e-905e-2e38a8faab77`. Staging previous `9c7eaca9-13f6-47d3-a2f0-419a3e3a87f4`. |
| 2026-12-20 | `guardian-agent-mcp@2.1.0` published on npm (05:05 UTC): adds `list_pending_payments` and `confirm_pending_payment` (missing from 2.0.0) and reports its package version to MCP clients. Kiro CLI used it on production the same day (`evidence/assistant-mcp-session/`). | npm package | A published version cannot be replaced. 2.0.0 stays installable. |
| 2026-12-20 | Full release without migration (commit `cf7d1f1`): an owner-prepared payment the agent never signs ends as `expired-unsigned` at its intent deadline (by chain time, only while its nonce is unused), so the owner console unlocks and offers **Start a new payment**; a hold past its deadline reports `held-expired-unclosed` until `closeExpiredHold`; the agent pending list uses chain time. The app, jobs, signer, relayer and ops Workers carry the new status lists and were deployed together, in that order of dependency (jobs, signer, relayer, ops, app). Identity Worker unchanged and not redeployed. Arena signer and relayer share the changed modules but were not redeployed: the arena vault's review threshold stays 0, so neither status can arise there. Before deploying, each staged config matched its live version exactly (variables, D1, services, secrets kept; production app 37 variables, 8 services, 12 secrets). Checked after each deploy (17 checks): pages and titles, the demo page content, `/api/vault-factory`, owner and agent API refusals without credentials, a decision read. On production also a live smoke on test vault A (`.guardian/release-smoke-2026-12-20.json`, not in the repository). | Restore points: production `00000706-00000000-00005147-69e7bfe5c61917af8812feb1c765155c`, staging `00000416-00000000-00005147-5c38a733d6abedd2658c15d1de5481f9`. Production: jobs `490e3738-9b18-4f67-979d-221989286a1f`, signer `134868d7-5ffe-468a-b0db-d75aa2d8ef12`, relayer `3de2fdce-6bcb-4242-8db8-4fce625a6909`, ops `b0ba54cc-999d-4995-a3dd-39a44a72d61c`, app `7f6b374c-b106-438d-bd87-74d2456168c8`. Staging: jobs `70e27c4f-37fe-46a3-979e-76a9e7270483`, signer `c2bd3014-0bea-407c-b35c-80b78b243ed1`, relayer `ed41470a-6c2f-4d97-ac45-cfa9b8c49577`, ops `be629bd9-bb33-4a8f-94da-cac506a78811`, app `b3211339-1542-4178-bdb0-8a7bc063e9fd`. | Production previous: jobs `05fdedb2-454b-4817-a390-325f89189773`, signer `33c8a942-c702-41cb-8829-f59d1fb367ff`, relayer `5e4b1653-8317-4908-a27e-790b54dcd385`, ops `4df3494f-8c76-418e-87ee-e130ede3eddf`, app `a2c5a2ee-e664-4eb4-b195-285f8aaf14e2`. Staging previous: jobs `36fe98fe-66a3-4097-a2da-f4d38ba22aaf`, signer `08e2f281-475b-4c08-a5cb-712d323cc7aa`, relayer `8dcb2bdc-d85c-45ff-8a41-de8b8afab2a0`, ops `132b67c0-e2ca-4740-bd68-b998a9dd6802`, app `0f58189c-ce44-4daa-a3f9-e6cdb531240d`. Roll back all five together (`npx wrangler rollback <id> --name <worker>`). Then set any `held-expired-unclosed` rows back to `held` (`UPDATE payment_operations SET status='held' WHERE status='held-expired-unclosed'`), because the older relayer treats that status as still in flight and would block the shared lane. `expired-unsigned` rows are harmless to the older code. |
| 2026-12-20 | App only (commit `5b59c38`): enrollment readback and activation decode receipt logs by their own topic (`web/shared/event-logs.mjs`). `decodeEventLog` with `eventName` also returned the `AgentRevoked` log of a replacing enrollment as a registration, so every replacing enrollment failed its readback with "Enrollment receipt or mandate readback is unavailable". Found when the demo vault's agent 3 was replaced by agent 4 (`0xbfd0618b4ad5c5cdae72d4c7a03d63199c9ce488648becf0c4073fec9bcc9558`, expires 2027-01-19 06:48 UTC); agent 4 was activated through the activate route by hand. The arena agent enrollment and the supplier approval check use the same helper. `/demo` shows agent 4 as the current enrollment. No Worker includes the changed files. Staged app configs matched the live versions exactly; 17 post-deploy checks passed on staging and production. | Production app `6c9b34a2-09ba-4a09-8648-11e1f23ce9a2`. Staging app `fc533235-0d09-417e-beb6-1e6ce3d12cea`. | Production previous `7f6b374c-b106-438d-bd87-74d2456168c8`. Staging previous `b3211339-1542-4178-bdb0-8a7bc063e9fd`. `npx wrangler rollback <id> --name <worker>`. |
| 2026-12-20 | `guardian-agent-mcp@2.1.1` published on npm (06:38 UTC): `waitForPayment` and the MCP tools treat `expired-unsigned` and `held-expired-unclosed` as final, and the tool descriptions explain both. Installed from npm afterwards: server version 2.1.1, all six tools. | npm package | A published version cannot be replaced. 2.1.0 still works but polls an expired payment until its wait times out. |
| 2026-12-20 | Release of commit `69b5a12` (migration `0025` and two Workers): migration `0025_request_recovery_cursor.sql` (`request_scan_cursor`, nullable, additive) applied to `guardian-identity` and `guardian-identity-staging` first; then the jobs Worker (supplier check in `propose.mjs`, `expired-signed` status) and the app. A signed payment ending as `expired-signed` only when no relayer nonce is reserved for it (a reserved operation stays `signed`, so a retry sends it and frees the relayer lane); a held payment whose recorded settlement no longer verifies is decided by the vault again; request-hash recovery scans in bounded chunks and also finds holds; the owner console keeps typed amounts when the invoice or supplier changes. Signer, relayer, ops, identity and arena Workers include no changed code and were not redeployed. Staged configs matched the live versions exactly (production jobs 3 variables, app 37 variables, 8 services, 12 secrets). Checked after each deploy (17 checks) on staging and production, plus a live smoke on test vault A (a model proposal for the selected supplier, one agent payment, a stable status read; transaction `0xb210ba74f24e7b4770e3e3fa0e532e7dcfc2701af0c2c16b390e78538418d249`). | Restore points: production `0000071b-00000000-00005147-884f93d5564a017704e5796669b551bc`, staging `00000430-00000000-00005147-2b6bccc49c106f5ffd71bc70e8f7f6c9`. Production: jobs `f12e3bac-01e5-4689-9c23-74073d85868e`, app `e2133e51-f52e-4687-833c-dfd3bd5e7561`. Staging: jobs `1e3fcf4d-115c-4e31-82f4-d8e58a290dd3`, app `8cd83639-8197-4933-b5b9-3cb495ca1ce1`. | Production previous: jobs `490e3738-9b18-4f67-979d-221989286a1f`, app `6c9b34a2-09ba-4a09-8648-11e1f23ce9a2`. Staging previous: jobs `70e27c4f-37fe-46a3-979e-76a9e7270483`, app `fc533235-0d09-417e-beb6-1e6ce3d12cea`. `npx wrangler rollback <id> --name <worker>`. The migration is additive, so previous versions keep working. Rows already marked `expired-signed` stay final: the older app returns them as they are and the relayer only relays `relaying` rows. |
| 2026-12-21 | Full release of commit `126b196` (migrations `0026`, `0027`, `0028` and jobs `0002`, all additive; applied to staging first, then production). Fixes from the code review: the mandate check refuses when it cannot list every mandate (`truncated`, `activeCountIsLowerBound`) and caches revoked or expired mandates once confirmed; invoice-level duplicate protection (`invoiceReference`, required for agent requests, `409 DUPLICATE_INVOICE`; **old agent clients are refused until updated**); proposals must match the invoice text; model jobs can be retried after a rate limit or provider failure, up to 5 attempts; supplier names are lowercased before hashing; supplier-proof retention no longer stalls; saved invoice text expires after 24 hours; `/demo` simulate button at the top and a vault and agent lookup on `/verify`. Staging check: 17 page and API checks and a live payment with a refused duplicate invoice. Production check: 17 page and API checks. After release the decision read returned `unavailable` on both environments (see the RPC note above). | Production: identity `e95afa52-09f1-4e82-af92-ffb1a0a7cffd`, jobs `7979ac7a-9579-442f-9154-a2ab9f86bf53`, signer `7528b47c-5279-4086-9b09-138b692ff84a`, relayer `29275cd7-b193-4eac-971e-d8c55bc769f9`, ops `f5981ad8-2d23-4a89-9d5f-21b969ab3c44`, app `6d176bfe-095a-4e05-9e3e-e811e785c5ba`. Staging: identity `9169c966-5f7d-48ae-8e06-4277e5eb12be`, jobs `27103342-0282-48b8-908d-803b016e1ee1`, signer `805cf0f7-a810-4eb6-ac32-baac732f0615`, relayer `03937107-17a1-415a-aec5-8a91eb2a1a36`, ops `ec30fcb5-b27b-4e12-a098-a6048b0a2196`, app `54e4b1af-1648-4e6a-8b12-ba99e0adc139`. | Previous production: identity `c81d5640-940b-40b9-b1c3-b8f3beaa487c`, jobs `f12e3bac-01e5-4689-9c23-74073d85868e`, signer `134868d7-5ffe-468a-b0db-d75aa2d8ef12`, relayer `3de2fdce-6bcb-4242-8db8-4fce625a6909`, ops `b0ba54cc-999d-4995-a3dd-39a44a72d61c`, app `e2133e51-f52e-4687-833c-dfd3bd5e7561`. Previous staging app `8cd83639-8197-4933-b5b9-3cb495ca1ce1`. D1 restore points: production identity `00000808-00000000-00005148-b6f98465704523c3ec710682663ea233`, jobs `00000018-00000000-00005148-478c83370b5fb657301732d29b86d5d5`; staging identity `00000486-00000000-00005147-b502a8f1482d83be78ee32155154aa09`, jobs `00000007-00000000-00005147-15655742e9bd35e0e0d74e50da9f3f81`. |
| 2026-12-21 | `guardian-agent-mcp@3.0.0` published on npm (04:05 UTC), breaking: `request_payment` and `requestPayment` require `invoiceReference`, and the signed request text has a new `invoiceReference:` line, so 2.x clients are refused by production from release `6d176bfe` on (HTTP 403). Checked after publishing: the registry lists 3.0.0 as `latest` with the shasum of the packed tarball (`f1156e44�`), a clean install picks up 3.0.0, and a call without `invoiceReference` is refused by the client. | npm package | A published version cannot be replaced. Use 3.0.1 or later. |
