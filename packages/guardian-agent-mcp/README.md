# guardian-agent-mcp

A local MCP server and JavaScript client for agents that pay approved suppliers from a
[Guardian](https://github.com/Abbas-Dev-786/ME-guardian/blob/main/docs/agent-api.md)
vault on the Meta Earth Hub testnet (chain 400, test MEC only).

The server runs on your machine. Your agent key stays there: the server signs locally
and sends only signatures to Guardian. Guardian never holds the key.

## What you need

From the vault owner (Guardian owner page):

- the **vault address**,
- your agent **enrolled** for the vault with your agent's signing address,
- an **agent credential** (`gak_…`) with the scopes you need (`payments`, `status`,
  `proposals`).

## Use it from an MCP client

Add this to your MCP client's configuration (Claude Desktop `claude_desktop_config.json`,
Kiro `.kiro/settings/mcp.json`, Cursor `mcp.json`, or any client that starts stdio
servers):

```json
{
  "mcpServers": {
    "guardian": {
      "command": "npx",
      "args": ["-y", "guardian-agent-mcp"],
      "env": {
        "GUARDIAN_URL": "https://guardian-verifier.abbasbhp787.workers.dev",
        "GUARDIAN_VAULT": "0xYourVault",
        "GUARDIAN_CREDENTIAL": "gak_…",
        "GUARDIAN_AGENT_KEY_FILE": "/path/to/agent-key.txt"
      }
    }
  }
}
```

- `GUARDIAN_AGENT_KEY_FILE` is a file that contains only the agent's private key
  (`0x` + 64 hex). Keep it readable only by you. You can pass the key directly in
  `GUARDIAN_AGENT_KEY` instead, but then it sits in the client's config file.
- `GUARDIAN_CHAIN_ID` is optional (default 400).

The package is on npm as [`guardian-agent-mcp`](https://www.npmjs.com/package/guardian-agent-mcp).
To run a local checkout instead, use `"command": "node"` and
`"args": ["/path/to/guardian/packages/guardian-agent-mcp/src/cli.mjs"]` after `npm install`
in the repository root.

## Tools

| Tool | What it does | Moves funds |
| --- | --- | --- |
| `prepare_proposal` | Reads invoice text with Guardian's model and suggests a payment. Pass `jobId` to check an earlier one. Invoice text goes to Guardian's model provider. | No |
| `request_payment` | Asks Guardian for a payment to an approved supplier, checks the returned intent, signs it, submits it and waits for the vault's decision. `operationId` is required: use one UUID per intended payment and reuse it on every retry. `invoiceReference` (the invoice number) is required; a second payment of the same invoice is refused. | Yes, within the vault's on-chain limits |
| `list_pending_payments` | Payments the owner prepared in the owner console that wait for your signature: supplier, recipient, amount, purpose and expiry. | No |
| `confirm_pending_payment` | Checks one waiting payment against the intent Guardian returns, signs it and submits it. Confirming again returns its status. | Yes, within the vault's on-chain limits |
| `payment_status` | Status of one of your payments, checked against the chain. | No |
| `verify_receipt` | The verifier's evidence for a payment transaction from your vault. | No |

### Retries and duplicate invoices

`operationId` is required (since 2.0.0). Reusing the same `operationId` after a timeout
or error returns the existing payment; it never pays twice. A new `operationId` is a new
payment.

`invoiceReference` is required too: the supplier's invoice number, or another ID unique
to that invoice. Guardian refuses a second payment from your vault to the same supplier
with the same reference, compared ignoring case and extra spaces (`INV 0042` and
` inv  0042` match). The refusal is HTTP 409 with code `DUPLICATE_INVOICE`,
`existingOperationId` and `existingStatus`; check that payment with `payment_status`
instead of paying again. The reference is free again only once the earlier payment ended
without moving funds and can no longer pay: `confirmed-denied`, `held-declined`,
`held-expired`, `held-expired-unclosed`, `expired-unsigned`, `expired-signed`,
`cancelled`, `failed` (at once if no intent was issued, otherwise like `reverted`), and
`reverted` 10 minutes after the intent's deadline, when the signed intent can no longer
reach the vault. Every other status keeps it, including `held`, `confirmed-executed`,
`dropped`, `replaced` and `ambiguous`. The reference is part of the signed request, so an
older client that does not send it fails the signature check.

A `held` payment is waiting for the owner's review. Its status later becomes
`confirmed-executed` (with `settlementTransactionHash`, the transaction that paid),
`held-declined` or `held-expired`. A hold that passed its deadline without being paid shows
`held-expired-unclosed` until it is closed on chain; it can no longer pay.

A payment the owner prepared that you did not sign within 10 minutes ends as
`expired-unsigned`. Nothing was sent. The owner prepares a new one to try again.

If relay fails after the agent signs, retry `confirm_pending_payment` with the same
operation ID. If the signed intent expires before Guardian reserves a relayer nonce or
sends a transaction, it ends as `expired-signed`: nothing was sent. Once a nonce is
reserved it does not expire, and a retry sends it so the vault records the outcome.
Check the status before starting a new payment.

There are no tools to change suppliers, limits or mandates. The credential cannot do
that, and neither can the agent key.

Before signing, the server checks that the intent Guardian returns is for your vault,
chain, key, native asset, payee, recipient, amount, purpose and a short deadline
window. If anything differs, it refuses to sign.

## Upgrading to 3.0.0

3.0.0 breaks 2.x clients. `request_payment` and `requestPayment` now require
`invoiceReference`, and the signed request text has a new `invoiceReference:` line.
A 2.x client signs the old text and Guardian refuses it (HTTP 403, because the
signature recovers to another key). Update the package and pass the supplier's
invoice number as `invoiceReference` on every new payment. Nothing else changes:
`operationId`, credentials, and the other tools work as before.
## Use the client in code

```js
import { privateKeyToAccount } from "viem/accounts"
import { createGuardianAgent } from "guardian-agent-mcp"

const agent = createGuardianAgent({
  baseUrl: "https://guardian-verifier.abbasbhp787.workers.dev",
  vault: "0xYourVault",
  credential: process.env.GUARDIAN_CREDENTIAL,
  account: privateKeyToAccount(process.env.AGENT_KEY),
})

const submitted = await agent.requestPayment({
  operationId: crypto.randomUUID(), // store it with the invoice; reuse it to retry
  invoiceReference: "INV-0042",     // the supplier's invoice number
  payeeId: "0x…",                  // from the owner's approved supplier
  proposedRecipient: "0x…",        // that supplier's payout address
  amount: "0.0001",                // MEC
  purpose: "Invoice 42",
})
const final = await agent.waitForPayment(submitted.operationId)
console.log(final.status, final.transactionHash)
```

Other methods: `pendingSignatures()`, `confirmPendingSignature(operationId)`, `paymentStatus(operationId)`, `receipt(txHash)`,
`prepareProposal({ documentText, supplierDisplayId })`, `getProposal(jobId)`,
`waitForProposal(jobId)`. API errors throw `GuardianApiError` with `status` and `code`.

## If something is exposed

Ask the vault owner to revoke the credential or the agent's mandate on the owner page.
A credential alone cannot pay: every payment also needs your key's signatures.
