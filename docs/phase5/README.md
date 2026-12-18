# Phase 5: external agent interface

Plan (`docs/multi-user-platform-plan.md`):

- Publish a versioned HTTP API and/or MCP server only after the tenant-aware authorization
  model is stable.
- Give agents scoped credentials that identify the owner, vault and enrolled agent, with
  revoke and rotate controls.
- Expose proposal preparation, payment request submission, status and receipt
  verification as separate capabilities. Do not expose owner administration to agent
  credentials.
- Apply the same schema, signer boundary, rate limits, spending policy and receipt
  reconciliation as the web UI.

**Exit:** a separately implemented agent can integrate from documented instructions and
cannot exceed the permissions of its on-chain mandate.

## Decisions (2026-12-17, approved by the owner)

| Decision                  | Choice                                                                                                                                                                                                         | Rejected                                                                                                                                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P5-1 Agent authentication | A bearer **agent credential** and the agent key's signatures, both on every payment. The signatures stay the authority; the credential adds identification, scopes, fast revocation and per-credential limits. | Signature only (no revoke or rotate without an on-chain transaction; no scopes)                                                                                                                            |
| P5-2 MCP                  | A **local stdio MCP server** (`packages/guardian-agent-mcp`) that runs on the agent's machine with the agent's key, plus the HTTP API.                                                                         | A hosted MCP server: it would have to hold agent keys (against D2) or hand signing to MCP clients that cannot sign typed data. The plan also keeps public MCP out of scope until tenant scoping is proven. |
| P5-3 Old routes           | `/api/agent/payment-requests` and `/payment-signatures` are aliases of v1 and **need a credential too**, so a revoked credential cannot fall back to them.                                                     | Keeping them open beside v1                                                                                                                                                                                |

## What was built

| Plan item                | Where                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Versioned HTTP API       | `/api/v1/agent/*` (`web/app/api/v1/agent/`, `web/server/agents/v1.mjs`). Guide: `agent-api.md`. Spec: `openapi.yaml`. Every response has `Guardian-Api-Version: 1` and errors have a `code`.                                                                                                                                                                                                                  |
| Scoped credentials       | `web/server/agents/credentials.mjs`, migration `0023_agent_credentials.sql`. A credential is bound to chain, vault, owner, agent ID and signer; scopes `payments`, `status`, `proposals`; 1 to 30 days and never past the mandate; at most 5 active per vault; only the SHA-256 of the token is stored; the token is shown once.                                                                              |
| Revoke and rotate        | Owner page → Agent mandates → **Agent credentials** (`web/app/owner/agent-credentials.jsx`), routes `/api/owner/agent-credentials` (list, issue), `/revoke`, `/rotate`. A credential also stops when its mandate is revoked, replaced or expires: each call checks on chain that the credential's agent is the vault's selected and only active mandate with the same signer.                                 |
| Separate capabilities    | `POST /proposals`, `GET /proposals/{jobId}`; `POST /payment-requests`, `POST /payment-signatures`; `GET /payments/{operationId}`; `GET /receipts/{txHash}`. No owner administration: an agent credential cannot reach any `/api/owner` route (those need an owner session).                                                                                                                                   |
| Same rules as the web UI | The v1 handlers call the same code as the owner page: request validation, `postCloudflarePayment` (policy, payee, daily allowance, gas budget, stop switch), the agent signature checks, the relayer, `getCloudflarePayment` reconciliation, the public verifier and the jobs Worker with the owner's model budget. Agent proposals are recorded in `agent_proposals`, so an agent sees only jobs it created. |
| Rate limits              | 30 requests a minute per client network (as before) and 60 a minute per credential, plus all existing budgets.                                                                                                                                                                                                                                                                                                |
| MCP server               | `packages/guardian-agent-mcp`: tools `prepare_proposal`, `request_payment`, `payment_status`, `verify_receipt`. The key can come from a file. Before signing, the client checks the intent's domain, chain, vault, key, payee, recipient and amount against the request.                                                                                                                                      |
| Retention                | Credentials are deleted 90 days after revocation or expiry; proposal links after 120 days (`web/server/retention.mjs`).                                                                                                                                                                                                                                                                                       |

## Tests

| File                                                        | Covers                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/agent-credentials.test.mjs`                          | Issue, token stored only as hash, expiry capped at the mandate, input checks, wrong or missing token, wrong chain, missing scope, expiry, per-credential rate limit, per-vault cap under parallel requests, revoke (and not from another vault), rotate, retention                                                                                                                                                         |
| `tests/agent-mcp.test.mjs`                                  | Client and server request text are byte-identical; the client refuses intents with another amount, recipient or key; the MCP server over real stdio lists only the four agent tools, signs with the local key, sends the credential, and refuses to start without configuration                                                                                                                                            |
| `tests/integration/agent-api-v1.test.mjs` (Anvil, local D1) | Two tenants: own-vault payment, status and receipt; another tenant's status, receipt, vault and waiting signature refused; missing, wrong, revoked and rotated credentials; scopes; over-cap, over-maximum and wrong-recipient payments move no funds; proposals visible only to the creating agent, owner jobs hidden; revoking the mandate on chain stops the credential for every route; the other tenant is unaffected |
| `tests/integration/tenant-agents.test.mjs`                  | The Phase 4 agent flow now through v1 with a credential                                                                                                                                                                                                                                                                                                                                                                    |

## Exit test on staging (2026-12-17)

A separate agent session with no prior context wrote its own agent
(`evidence/phase5/independent-agent/agent.mjs`) from `agent-api.md` and `openapi.yaml`
only, using viem for signing and no Guardian code or client package. Run against staging
on chain 400 with a credential the owner issued through the owner API, it passed 12 of 12
checks (`evidence/phase5/independent-agent/report.json`):

| Check                                                      | Result                                                                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Two-step payment of 0.0000001 MEC to the approved supplier | `confirmed-executed`, tx `0xb9e7e04f…6bcd3`; the public verifier shows `PaymentExecuted` from vault A, 100000000000 wei to `0xD65c…5665` |
| Receipt route                                              | Executed decision for vault A                                                                                                            |
| Retry with the same `operationId`                          | Same payment and transaction returned; no second payment                                                                                 |
| Body naming another tenant's vault                         | 403 `wrong_vault`                                                                                                                        |
| 0.000002 MEC (over the cap and the platform maximum)       | 400 at step 1, nothing signed                                                                                                            |
| Recipient that is not the approved payout                  | Denied on chain, `reasonCode` 10, tx `0x8445cfd0…cef8e`; no funds moved                                                                  |
| Status-only credential                                     | Payment 403 `scope_missing`; status read 200                                                                                             |
| No credential, made-up credential                          | 401 `credential_invalid`                                                                                                                 |
| Unknown operation, another vault's receipt                 | 404; own vault's earlier receipt 200                                                                                                     |
| Proposals                                                  | 503 `unavailable` (staging has no model key), documented error shape                                                                     |
| Headers and errors                                         | Every response had `Guardian-Api-Version: 1`; every error had `error` and `code`                                                         |

The agent recorded eight places where the guide was unclear; seven were fixed in
`386e6af` (listed in the report). One was an API bug: an invalid request signature had no
`signature_invalid` code. The staging app was deployed before that fix.

## Production (2026-12-17)

Released from `phase-5-agent-api` at `2559f6c` with the owner's approval.

| Step                                                     | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Restore point                                            | `guardian-identity` Time Travel bookmark `000003ab-00000000-00005144-1824ae202ab41da47275d289694401ad`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Migration                                                | `0023_agent_credentials.sql` (two new tables)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Workers                                                  | identity `c81d5640…`, signer `e5c1beea…`, relayer `bf8d9f95…`, jobs `7eca2294…`, `guardian-ops` `6414a856…`, app `0a126c7a…`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Phase 4 checks                                           | 12 of 12 again after the release                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Phase 5 checks (`evidence/phase5/production-smoke.json`) | The owner activated the agent and issued scoped credentials through the owner API; the agent paid 0.0000001 MEC (`confirmed-executed`, receipt and public verifier agree, retry returned the same payment); another vault, a status-only credential paying, no credential, an invalid request signature (`signature_invalid`), another vault's receipt and the unversioned route without a credential were refused; a proposal from a synthetic invoice returned the approved payee ID, payout address and amount; a revoked credential stopped at once; rotation replaced the token; no test credential was left active |

The first proposal check used an invoice without the supplier's payee ID and payout
address, and the model correctly refused it. That showed the docs described
`supplierDisplayId` as a display name; it is the target supplier's payee ID. The guide,
the OpenAPI spec and the MCP tool description now say so.

Staging was redeployed from the same commit: app `3f23c5fd…`, identity `ddcdf12f…`,
signer `c40bb82f…`, relayer `e8f2d229…`, jobs `659e5111…`, ops `cbc5f52e…`.

## npm release (2026-12-17)

`guardian-agent-mcp@1.0.0` is published on npm under the MIT license
(https://www.npmjs.com/package/guardian-agent-mcp), through npm's staged publishing with
the owner's 2FA approval. The registry tarball's shasum (`5a987c0f…`) matches the local
pack, and `npx -y guardian-agent-mcp` starts from an empty folder. Later releases need a
new version number (1.0.1 and up); a published version cannot be replaced.

## App release: UI fixes (2026-12-17)

App-only release from `main` at `5da2c9e` (UI changes in `8a8965a`), approved by the
owner. No Worker other than the app, no migration and no secret changed.

| Item          | Detail                                                                                                                                                                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Changes       | Page titles and description; "public public" typo on `/verify`; shorter transaction hash placeholder; 24 px back links; arena deploy page shows "unavailable" instead of loading forever; `keep_names: false` in `web/wrangler.jsonc`, which removes the `__name is not defined` error from the inline theme script |
| Build         | Two isolated stages (`scripts/cloudflare-stage.mjs`), each with the environment check passed                                                                                                                                                                                                                        |
| Staging       | `guardian-verifier-staging` `854d1d0a…` (previous `1fe9488e…`). Variables, services and D1 compared with the previous version before deploying; the per-payment limit was kept at the previous staging value, 1000000000000 base units                                                                              |
| Production    | `guardian-verifier` `3c0d49a6…` (previous `9badb598…`). Same 37 variables, 7 services, 12 secrets and D1 database as the previous version                                                                                                                                                                           |
| Checks (both) | `/`, `/verify`, `/owner`, `/arena`, `/arena/deploy` and a decision page return 200 with their titles and without `__name(`; `/api/vault-factory` 200; owner and agent API without credentials 401                                                                                                                   |
| Rollback      | `wrangler rollback` to the previous version IDs above                                                                                                                                                                                                                                                               |

Not checked: anything that reads the chain. Since 2026-12-17 16:00 UTC the ME testnet
endpoints (`*.explorer-testnet.me`) return 403 to requests from Cloudflare Workers, so the
verifier, ME ID lookups, payments and the ops monitor fail on every Guardian Worker. The
same endpoints answer from outside Cloudflare.

## App release: browser-side verifier fallback (2026-12-18)

The ME testnet RPC still refuses Cloudflare Workers by their egress address (confirmed:
headers and `placement.region` do not change that address). While that lasts, the public
verifier pages now read the chain from the visitor's browser when the server read is
unavailable. A judge's browser is not a blocked address, and the RPC allows cross-origin
requests, so the verifier works without any dependency on Meta Earth.

| Item                                | Detail                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How it works                        | `/verify` and `/verify/decisions/[txHash]` try the server read first. On `unavailable`, they render a client component that runs the same verification code (`web/shared/browser-verify.mjs`, reusing `payment-receipt.mjs`, `mandate.mjs`, `platform.mjs`) against the RPC from the browser. When the server path recovers, the fallback is never shown; nothing to revert. |
| Scope                               | Verifier pages only. ME ID enrollment, payment submission and the ops monitor still run server-side and remain blocked until the RPC accepts the Workers again (or a proxy is added).                                                                                                                                                                                        |
| Public inputs passed to the browser | RPC URL, chain ID, confirmations, and the public `GUARDIAN_DEPLOYMENT_JSON`, `GUARDIAN_PLATFORM_JSON`, `GUARDIAN_IDENTITY_OBSERVATION_JSON`. No secret, key or database access.                                                                                                                                                                                              |
| Verified                            | Node test of `browser-verify.mjs` against the live RPC: the three DEMO-01 transactions and a factory-vault payment resolve and decode correctly. Headless-browser test on staging and production: the changed-address denial (reason, recorded payee, proposed attacker address), the benign execution and the mandate card all render from the browser read.                |
| Staging                             | `guardian-verifier-staging` `005dcaa9…`                                                                                                                                                                                                                                                                                                                                      |
| Production                          | `guardian-verifier` `7f145778…` (previous `3c0d49a6…`)                                                                                                                                                                                                                                                                                                                       |
| Rollback                            | `wrangler rollback` to `3c0d49a6…`                                                                                                                                                                                                                                                                                                                                           |

## Not done yet

- Nothing from the Phase 5 plan. The beta evidence for Phase 4 (participant logs, the
  independent reviewer's report) is still outstanding.
