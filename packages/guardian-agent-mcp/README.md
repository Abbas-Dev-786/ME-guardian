# guardian-agent-mcp

A local MCP server and JavaScript client for agents that pay approved suppliers from a
[Guardian](https://github.com/Abbas-Dev-786/ME-guardian/blob/main/docs/agent-api.md)
vault on the Meta Earth Hub testnet (chain 400, test MEC only).

The server runs on your machine. Your agent key stays there: the server signs locally
and sends only signatures to Guardian. Guardian never holds the key.

## Use it from an MCP client

> **Release status.** The install, sign-in and signed-out startup described first need
> version 3.1.0 or later (3.1.1 or later fixes asking for more permissions after you are
> already connected, and the Cursor entry). 3.0.0 still needs the credentials in the
> environment at startup (see [Legacy environment setup](#legacy-environment-setup)).
> **Browser pairing is switched on per deployment.** The Guardian server ships the pairing
> endpoints turned off. Until the operator sets `GUARDIAN_MCP_PAIRING=enabled`, `login`
> reports `pairing_unavailable`; use the legacy environment setup to pay in that case.

### Add Guardian to a harness

Preview first. Nothing is written until you confirm.

```sh
npx -y guardian-agent-mcp@3.1.1 install            # detect harnesses, preview the diff
npx -y guardian-agent-mcp@3.1.1 install --yes      # write after reviewing
npx -y guardian-agent-mcp@3.1.1 uninstall          # remove only Guardian's entry
```

The installer edits only the `guardian` entry. It keeps your other servers, key order,
indentation and line endings, copies the old file to `<file>.bak` first, and refuses to
touch a file that is not valid JSON. It never runs during `npm install`; the package has
no install scripts. The entry it writes is:

```json
{ "command": "npx", "args": ["-y", "guardian-agent-mcp@3.1.1", "serve"] }
```

**Choose personal scope.** A project file can be edited by anyone who controls the
repository, and could point your agent at another package, signer or backend. The
installer warns when you choose project scope.

### Manual configuration

Use these if you prefer to edit the file yourself. The paths and formats follow each
vendor's documentation (sources are listed in `src/installer.mjs`). They were checked against the documentation, not by running every harness.

| Harness | Personal scope | Project scope | Format |
| --- | --- | --- | --- |
| Claude Code | Run `claude mcp add --scope user guardian -- npx -y guardian-agent-mcp@3.1.1 serve`. The file is `~/.claude.json`, which Claude Code manages itself; the installer does not edit it. | `.mcp.json` in the project root. Claude Code asks you to approve it. | JSON, top-level `mcpServers` |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` | JSON, top-level `mcpServers` |
| Kiro | `~/.kiro/settings/mcp.json` | `.kiro/settings/mcp.json` (wins over the user file) | JSON, top-level `mcpServers` |
| Codex | `~/.codex/config.toml` | `.codex/config.toml` (trusted projects only) | TOML, `[mcp_servers.guardian]` |

On Windows `~` is your user profile folder. Codex's `CODEX_HOME` override is not
handled by the installer.

JSON harnesses (Cursor, Kiro, Claude Code `.mcp.json`):

```json
{
  "mcpServers": {
    "guardian": {
      "command": "npx",
      "args": ["-y", "guardian-agent-mcp@3.1.1", "serve"]
    }
  }
}
```

Cursor documents `"type": "stdio"` as required for local command servers, so its entry also has
that field (the installer adds it): `"guardian": { "type": "stdio", "command": "npx", "args": [...] }`.

Codex:

```toml
[mcp_servers.guardian]
command = "npx"
args = ["-y", "guardian-agent-mcp@3.1.1", "serve"]
```

Other clients that start stdio servers can use the same `command` and `args`. They are
not tested and the installer does not touch them. Pin the version you tested.

### Sign in, check, sign out

Run these in a terminal, or ask the agent to call the matching tools (`guardian_login`,
`guardian_status`, `guardian_logout`):

```sh
npx -y guardian-agent-mcp@3.1.1 login [--origin URL] [--scopes status,proposals,payments] [--no-browser]
npx -y guardian-agent-mcp@3.1.1 status [--json]
npx -y guardian-agent-mcp@3.1.1 logout
```

- **Signed-out start.** With no Guardian environment variables and no saved connection,
  the server starts, lists all tools and answers payment tools with
  `login_required`. It does not open a browser, create a key or contact Guardian.
- **`login`** creates (or reuses) a local signer, asks Guardian for a pairing link and
  code, and waits for you to approve in the browser. Only the explicit `login` command
  or `guardian_login` tool does this. If the server does not have the pairing
  endpoints yet (404 or 501), it reports `pairing_unavailable` and changes nothing
  except the local signer.
- **`status`** shows state, origin, vault, chain, mandate, signer address, scopes, expiry
  and where secrets are stored. It never prints a secret. When connected it also checks
  with Guardian; if Guardian is unreachable it reports `live: "unreachable"`.
- **`logout`** revokes this installation's credential at Guardian and clears it locally.
  It keeps the signer key. If Guardian is unreachable, local use stops immediately and
  the result says remote revocation is pending. **Logout does not revoke the on-chain
  mandate.** The vault owner does that separately on the owner page.

A payment interrupted by sign-in is never queued or replayed. Ask again after you are
connected.

### Legacy environment setup

Existing configurations keep working unchanged. If **all** of `GUARDIAN_URL`,
`GUARDIAN_VAULT`, `GUARDIAN_CREDENTIAL` and a key (`GUARDIAN_AGENT_KEY` or
`GUARDIAN_AGENT_KEY_FILE`) are set, the server uses them exactly as before and never
switches to a saved connection. If only some are set it stops and names the missing
ones.

What you need from the vault owner (Guardian owner page):

- the **vault address**,
- your agent **enrolled** for the vault with your agent's signing address,
- an **agent credential** (`gak_…`) with the scopes you need (`payments`, `status`,
  `proposals`).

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

### Security notes

- **Where things are stored.** The agent key and the credential token (`gak_…`) go in
  your operating system's secret store when one is available (macOS Keychain, Windows
  DPAPI, Linux `secret-tool`). A small metadata file (state, origin, vault, signer
  address, scopes, expiry; no secrets) sits in your user application-data folder, one
  file per Guardian origin so staging and production never mix. Nothing is written to
  your project, to the harness config, to tool arguments or to logs.
- **Session-only fallback.** If no secure store is available, the server keeps secrets
  in memory only and says so in `login` and `status`. After a restart you must pair
  again, and a signer created in that session cannot be recovered. It never falls back
  to a plaintext file.
- **Trusted origin.** The Guardian origin comes only from `--origin`, `GUARDIAN_URL` or
  the built-in default. A tool argument, invoice or chat message cannot change it. It
  must be `https` (loopback may use `http`).
- **Workstation trust boundary.** Anyone who can run code as your user on this machine
  can use a signer you have authorized, within the mandate's limits. Treat a
  compromised workstation as a compromised signer: ask the owner to revoke the mandate.
- **Logout is not mandate revocation.** `guardian_logout` and `logout` revoke this
  installation's credential only. The agent's on-chain mandate stays active until the
  owner revokes it.
- **Pairing prompts.** Approve a pairing request in the browser only if you started
  it, and compare the code and signer address shown there with your terminal.

## Tools

| Tool | What it does | Moves funds |
| --- | --- | --- |
| `prepare_proposal` | Reads invoice text with Guardian's model and suggests a payment, and saves the proposal on this computer (not secret; no key or credential) for `request_payment`. Pass `jobId` to check an earlier one. Invoice text goes to Guardian's model provider. Needs the `proposals` permission. | No |
| `request_payment` | Pays an approved supplier. With no payment fields it pays the single saved proposal from `prepare_proposal` (or the one named by `proposalId`): it re-checks the supplier, approved address, caps, asset, amount and invoice reference, returns `needs_review` with reasons instead of paying when anything is off, and saves the operation ID before it submits. Asking again for the same proposal checks that operation and never pays twice. It checks the returned intent, signs it, waits briefly and returns the `operationId`, status and an `outcome`: `confirmed` (with `verifierUrl`), `held` (with `ownerReviewUrl`), `declined`, `denied`, `expired`, `unknown` or `pending`. The manual form takes `payeeId`, `recipient`, `amount`, `purpose`, `invoiceReference` and `operationId` together; reuse one UUID per intended payment on every retry, and a second payment of the same invoice is refused. | Yes, within the vault's on-chain limits |
| `list_pending_payments` | Payments the owner prepared in the owner console that wait for your signature: supplier, recipient, amount, purpose and expiry. | No |
| `confirm_pending_payment` | Checks one waiting payment against the intent Guardian returns, signs it and submits it. Confirming again returns its status. | Yes, within the vault's on-chain limits |
| `payment_status` | Status of one of your payments, checked against the chain. | No |
| `verify_receipt` | The verifier's evidence for a payment transaction from your vault. | No |
| `vault_summary` | The vault's asset, balance, per-payment and daily caps, spent today, review threshold, frozen flag and the agent's mandate. Needs `status`. | No |
| `supplier_status` | Whether a supplier ID (0x payee ID) is approved, and its approved payout address. Unknown IDs return `known: false`. Needs `status`. | No |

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
