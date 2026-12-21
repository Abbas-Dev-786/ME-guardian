# Connecting an agent to Guardian

Your agent keeps its own signing key. Guardian never holds it and cannot sign for it. This page covers the older two-step routes with the helper in this repository. New integrations should use the versioned API in [`agent-api.md`](agent-api.md) or the MCP server in [`packages/guardian-agent-mcp`](../packages/guardian-agent-mcp/README.md).
Guardian checks the agent's signatures, prepares payments against your vault's rules, and
relays them. Your vault's limits and approved suppliers decide whether a payment runs.

## Connect through the MCP server

The MCP server in [`packages/guardian-agent-mcp`](../packages/guardian-agent-mcp/README.md)
is the easiest way to use these routes from a coding harness. Its README has the full
steps. In short:

1. **Install** with `npx -y guardian-agent-mcp@<released-version> install`. It previews
   the exact config change for Claude Code (project `.mcp.json`), Cursor, Kiro or Codex,
   merges only Guardian's entry and writes only after you confirm with `--yes`. It never
   runs during `npm install`. Prefer personal scope: a project file can be edited by
   anyone with write access to the repository and could choose your signer or backend.
   For Claude Code personal scope, run `claude mcp add --scope user` yourself (see the
   README). Any other client is manual-only.
2. **Start signed out.** With no Guardian environment variables and no saved
   connection, the server starts and lists its tools. Payment tools answer
   `login_required`. Nothing opens a browser, creates a key or contacts Guardian.
3. **`login`, `status`, `logout`** (CLI commands or the `guardian_login`,
   `guardian_status`, `guardian_logout` tools) pair this installation through the
   browser, show the connection and disconnect it.

What works today:

- **Legacy environment setup still works.** If `GUARDIAN_URL`, `GUARDIAN_VAULT`,
  `GUARDIAN_CREDENTIAL` and an agent key are all set, the server behaves as before and
  never switches to a saved connection. Partial settings are an error that names the
  missing variables.
- **Pairing is switched on per deployment.** The server ships the pairing endpoints
  turned off (`GUARDIAN_MCP_PAIRING`, see `docs/deployment.md`). On a deployment where they
  are off, `login` reports `pairing_unavailable` and nothing is connected. Use the
  credential steps below to pay there.

Storage and security boundaries:

- The agent key and the credential token live in the operating system's secret store.
  Only non-secret metadata (state, origin, vault, signer address, scopes, expiry) is a
  file in your user application-data folder. Nothing goes in the workspace, the harness
  config, tool arguments or logs.
- If no secret store is available, secrets stay in memory for the session, `login` and
  `status` say so, and you must pair again after a restart. Plaintext is never written.
- The Guardian origin is taken only from `--origin`, `GUARDIAN_URL` or the default,
  never from a tool argument, invoice or chat text.
- Code running as your user on the same machine can use a signer you have authorized,
  within the mandate's limits. `guardian_logout` revokes this installation's credential
  only. It does **not** revoke the on-chain mandate; the owner does that separately.
## Before the agent can pay

The vault owner does these once, in the owner console (see the [owner guide](owner-guide.md)):

1. Create a vault and set its per-payment and daily limits.
2. Approve the supplier (payee ID and payout address).
3. Enroll the agent: enter the agent's **signing address** (the public address of its key),
   a name and how long the mandate lasts (1 to 30 days). The wallet signs the enrollment.
4. Fund the vault with test MEC.
5. Issue an agent credential with payment and status scopes. Both the versioned and unversioned routes require it.

Guardian uses one active agent per vault. If more than one mandate is active, Guardian
stops preparing and relaying payments until the owner revokes the extras.

## Making a payment

Two signed requests. With the helper in this repository:

```js
import { privateKeyToAccount } from "viem/accounts"
import { requestPayment } from "./web/shared/agent-client.mjs"

const result = await requestPayment({
  baseUrl: "https://guardian-verifier-staging.abbasbhp787.workers.dev",
  vault: "0xYourVault",
  credential: process.env.AGENT_CREDENTIAL,
  account: privateKeyToAccount(process.env.AGENT_KEY),
  proposal: {
    operationId: crypto.randomUUID(), // reuse it to retry safely
    invoiceReference: "INV-0042",     // the supplier's invoice number
    payeeId: "0x…",                   // from the owner's approved supplier
    proposedRecipient: "0x…",         // that supplier's payout address
    amount: "0.0001",                 // in MEC
    purpose: "Invoice 42",
  },
})
```

Or from a shell: `AGENT_KEY=0x… AGENT_CREDENTIAL=gak_… node web/scripts/agent-pay.mjs --url … --vault … --payee …
--recipient … --amount … --purpose "…"`.

### What the helper sends

**1. `POST /api/agent/payment-requests`**

```json
{
  "vault": "0x…", "operationId": "uuid", "payeeId": "0x…",
  "proposedRecipient": "0x…", "amount": "0.0001", "purpose": "Invoice 42",
  "invoiceReference": "INV-0042", "issuedAt": 1797400000, "signature": "0x…"
}
```

`signature` is an EIP-191 `personal_sign` by the agent key over this exact text
(`web/shared/agent-request.mjs`):

```
Guardian agent payment request
chainId: <400 on the ME testnet>
vault: <checksummed vault>
operationId: <lower-case uuid>
payeeId: <lower-case 0x…>
recipient: <checksummed address>
amount: <amount as sent>
purpose: <purpose as a JSON string>
invoiceReference: <invoiceReference as sent, as a JSON string>
issuedAt: <unix seconds>
```

Guardian accepts it within 5 minutes of `issuedAt`, only from the vault's selected agent
while that is the vault's only active mandate. It runs the same checks as the owner page.
The reply is `202` with `status: "awaiting-agent-signature"`, a `requestHash` and the exact
EIP-712 `typedData` of the payment intent. The intent expires 10 minutes after it is
prepared.

**2. `POST /api/agent/payment-signatures`**

```json
{ "requestHash": "0x…", "signature": "0x…" }
```

`signature` is the agent's EIP-712 signature over `typedData` (a canonical signature:
low `s`, `v` of 27 or 28; standard libraries produce this). The reply has the operation
`status` and, once relayed, the `transactionHash`.

The helper checks that the returned intent is for the same vault, payee and recipient
before it signs.

## Responses to handle

| Status | Meaning |
| --- | --- |
| `202` | Prepared; sign the returned intent. |
| `200` | Relayed (`submitted`), or the existing state of a retried `operationId`. |
| `400` | Malformed request, a new payment without `invoiceReference`, or `issuedAt` too far from now. |
| `401` | The request signature is invalid. |
| `403` | This key is not the vault's selected active agent. |
| `404` | Unknown vault, or no payment waiting for this request hash. |
| `409` | More than one active mandate, a used signature, or an expired intent. Code `DUPLICATE_INVOICE`: another operation (`existingOperationId`, `existingStatus`) holds this invoice reference for the same supplier; check its status instead of paying again. |
| `429` | Rate limit (30 requests a minute per client network) or the vault's daily limit. |
| `503` | Payments are paused by the operator, or a service is unavailable. Retry later with the same `operationId`. |

## If the agent key is lost or exposed

Ask the owner to revoke the agent on the owner page (**Agent** tab, then Revoke), then
enroll a new key. Revoking stops every unsent intent from that key; funds stay in the vault.
If a payment you do not recognise happened, the owner should also freeze the vault.
