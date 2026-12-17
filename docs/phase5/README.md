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

| Decision | Choice | Rejected |
| --- | --- | --- |
| P5-1 Agent authentication | A bearer **agent credential** and the agent key's signatures, both on every payment. The signatures stay the authority; the credential adds identification, scopes, fast revocation and per-credential limits. | Signature only (no revoke or rotate without an on-chain transaction; no scopes) |
| P5-2 MCP | A **local stdio MCP server** (`packages/guardian-agent-mcp`) that runs on the agent's machine with the agent's key, plus the HTTP API. | A hosted MCP server: it would have to hold agent keys (against D2) or hand signing to MCP clients that cannot sign typed data. The plan also keeps public MCP out of scope until tenant scoping is proven. |
| P5-3 Old routes | `/api/agent/payment-requests` and `/payment-signatures` are aliases of v1 and **need a credential too**, so a revoked credential cannot fall back to them. | Keeping them open beside v1 |

## What was built

| Plan item | Where |
| --- | --- |
| Versioned HTTP API | `/api/v1/agent/*` (`web/app/api/v1/agent/`, `web/server/agents/v1.mjs`). Guide: `agent-api.md`. Spec: `openapi.yaml`. Every response has `Guardian-Api-Version: 1` and errors have a `code`. |
| Scoped credentials | `web/server/agents/credentials.mjs`, migration `0023_agent_credentials.sql`. A credential is bound to chain, vault, owner, agent ID and signer; scopes `payments`, `status`, `proposals`; 1 to 30 days and never past the mandate; at most 5 active per vault; only the SHA-256 of the token is stored; the token is shown once. |
| Revoke and rotate | Owner page → Agent mandates → **Agent credentials** (`web/app/owner/agent-credentials.jsx`), routes `/api/owner/agent-credentials` (list, issue), `/revoke`, `/rotate`. A credential also stops when its mandate is revoked, replaced or expires: each call checks on chain that the credential's agent is the vault's selected and only active mandate with the same signer. |
| Separate capabilities | `POST /proposals`, `GET /proposals/{jobId}`; `POST /payment-requests`, `POST /payment-signatures`; `GET /payments/{operationId}`; `GET /receipts/{txHash}`. No owner administration: an agent credential cannot reach any `/api/owner` route (those need an owner session). |
| Same rules as the web UI | The v1 handlers call the same code as the owner page: request validation, `postCloudflarePayment` (policy, payee, daily allowance, gas budget, stop switch), the agent signature checks, the relayer, `getCloudflarePayment` reconciliation, the public verifier and the jobs Worker with the owner's model budget. Agent proposals are recorded in `agent_proposals`, so an agent sees only jobs it created. |
| Rate limits | 30 requests a minute per client network (as before) and 60 a minute per credential, plus all existing budgets. |
| MCP server | `packages/guardian-agent-mcp`: tools `prepare_proposal`, `request_payment`, `payment_status`, `verify_receipt`. The key can come from a file. Before signing, the client checks the intent's domain, chain, vault, key, payee, recipient and amount against the request. |
| Retention | Credentials are deleted 90 days after revocation or expiry; proposal links after 120 days (`web/server/retention.mjs`). |

## Tests

| File | Covers |
| --- | --- |
| `tests/agent-credentials.test.mjs` | Issue, token stored only as hash, expiry capped at the mandate, input checks, wrong or missing token, wrong chain, missing scope, expiry, per-credential rate limit, per-vault cap under parallel requests, revoke (and not from another vault), rotate, retention |
| `tests/agent-mcp.test.mjs` | Client and server request text are byte-identical; the client refuses intents with another amount, recipient or key; the MCP server over real stdio lists only the four agent tools, signs with the local key, sends the credential, and refuses to start without configuration |
| `tests/integration/agent-api-v1.test.mjs` (Anvil, local D1) | Two tenants: own-vault payment, status and receipt; another tenant's status, receipt, vault and waiting signature refused; missing, wrong, revoked and rotated credentials; scopes; over-cap, over-maximum and wrong-recipient payments move no funds; proposals visible only to the creating agent, owner jobs hidden; revoking the mandate on chain stops the credential for every route; the other tenant is unaffected |
| `tests/integration/tenant-agents.test.mjs` | The Phase 4 agent flow now through v1 with a credential |

## Not done yet

- Publishing `guardian-agent-mcp` to npm needs an npm account. Until then it runs from a
  checkout (`packages/guardian-agent-mcp/README.md`).
- Deployment to staging and production, and the exit test with a separately written agent
  on chain 400 (below).
