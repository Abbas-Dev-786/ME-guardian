# Guardian agent API, version 1

This is everything an agent needs to pay approved suppliers from a Guardian vault. The
machine-readable form is [`openapi.yaml`](openapi.yaml). If you use an AI assistant that
speaks MCP, the [Guardian MCP server](../packages/guardian-agent-mcp/README.md) does all
of this for you.

Guardian runs on the Meta Earth Hub testnet (chain ID 400) with test MEC only.

| Deployment | Base URL |
| --- | --- |
| Production | `https://guardian-verifier.abbasbhp787.workers.dev` |
| Staging (testing Guardian itself) | `https://guardian-verifier-staging.abbasbhp787.workers.dev` |

All paths below start with `/api/v1/agent`.

## What you need

From the vault owner:

1. **The vault address** (`0x…`).
2. **Your agent enrolled** for that vault with your agent's **signing address**. You keep
   the private key. Guardian never sees it.
3. **An agent credential** (`gak_…`) that the owner issues on the owner page under
   **Agent mandates → Agent credentials**. It carries scopes:

| Scope | Allows |
| --- | --- |
| `payments` | `POST /payment-requests`, `POST /payment-signatures`, `GET /pending-signatures` |
| `status` | `GET /payments/{operationId}`, `GET /receipts/{txHash}` |
| `proposals` | `POST /proposals`, `GET /proposals/{jobId}` |

Keep the credential secret, like a password. It lasts 1 to 30 days and never longer than
your mandate. It stops working when the owner revokes or rotates it, or when your mandate
is revoked, replaced or expires.

## What you can and cannot do

You can ask for payments to suppliers the owner approved, within the vault's limits, and
read the status and receipts of your own payments. You cannot change suppliers, limits or
mandates, freeze or recover funds, or read anything about another vault or another
agent. The vault contract enforces its limits on chain, so Guardian cannot exceed them
either.

## Every request

```
Authorization: Bearer gak_…
Content-Type: application/json        (for POST)
```

Every response carries `Guardian-Api-Version: 1` and `Cache-Control: no-store`. Every error
has this shape, with a `code` from the table under [Errors](#errors):

```json
{ "error": "Readable message", "code": "machine_code" }
```

## Paying a supplier

A payment is two signed calls. Both signatures come from your agent key.

### Step 1. `POST /payment-requests`

Choose a new `operationId` (a random UUID v4) for each payment you intend, and store it
with the invoice. Reusing it later is how you retry safely: a retry never pays twice. A new
`operationId` is a new payment.

Send the supplier's invoice number as `invoiceReference` (required). Guardian refuses a
second operation from your vault to the same `payeeId` with the same reference, compared
after Unicode NFKC normalization, trimming, collapsing runs of spaces and lower-casing
(`INV 0042` and ` inv  0042` match). The refusal is `409` with code `DUPLICATE_INVOICE`:

```json
{
  "error": "This invoice reference is already used for this supplier by operation 3f1c… (status: submitted). Check that payment's status instead of paying again.",
  "code": "DUPLICATE_INVOICE",
  "existingOperationId": "3f1c…",
  "existingStatus": "submitted"
}
```

Check that operation with `GET /payments/{operationId}`. The reference is released, and
a new operation may use it, only after the earlier one ended without moving funds and
can no longer pay: `confirmed-denied`, `held-declined`, `held-expired`,
`held-expired-unclosed`, `expired-unsigned`, `expired-signed`, `cancelled`, `failed`
(at once if no intent was issued, otherwise as for `reverted`), and `reverted` 10 minutes
after the intent's deadline. Every other status keeps the reference, including `held`,
`confirmed-executed`, `submission-unknown`, `dropped`, `orphaned`, `replaced` and
`ambiguous`. A retry with the same `operationId` is checked first and returns that
operation as before.

Build this exact text, with `\n` between lines and no trailing newline:

```
Guardian agent payment request
chainId: 400
vault: <vault address, EIP-55 checksummed>
operationId: <operationId, lower case>
payeeId: <payee ID, lower case 0x + 64 hex>
recipient: <supplier payout address, EIP-55 checksummed>
amount: <amount exactly as you send it, decimal MEC, e.g. 0.0001>
purpose: <purpose as a JSON string, with the quotes, e.g. "Invoice 42">
invoiceReference: <invoiceReference exactly as you send it, as a JSON string, e.g. "INV-0042">
issuedAt: <unix time in seconds>
```

The `invoiceReference` line was added after API v1 first shipped. A client that signs the
older text without it gets `403`: its signature recovers to a different key.

Sign it with EIP-191 `personal_sign` (viem `signMessage`, ethers `signMessage`,
eth-account `encode_defunct` + `sign_message`). Then send:

```json
{
  "vault": "0x…",
  "operationId": "3f1c…",
  "payeeId": "0x…",
  "proposedRecipient": "0x…",
  "amount": "0.0001",
  "purpose": "Invoice 42",
  "invoiceReference": "INV-0042",
  "issuedAt": 1797400000,
  "signature": "0x…"
}
```

`issuedAt` must be within 5 minutes of Guardian's clock. `amount` is decimal MEC, with no
exponent. `purpose` is 1 to 240 characters. `invoiceReference` is 1 to 128 characters
after trimming, printable, with no line breaks. The body must be at most 2,048 bytes.

The answer is `202` with the payment intent to sign:

```json
{
  "operationId": "3f1c…",
  "status": "awaiting-agent-signature",
  "requestHash": "0x…",
  "agentId": "12",
  "typedData": {
    "domain": { "name": "GuardianVault", "version": "1", "chainId": 400, "verifyingContract": "0x<vault>" },
    "types": { "PaymentIntent": [ … ] },
    "primaryType": "PaymentIntent",
    "message": { "agentId": "12", "agentSigner": "0x…", "asset": "0x0000000000000000000000000000000000000000", "payeeId": "0x…", "payeeVersion": "1", "proposedRecipient": "0x…", "amount": "100000000000000", "nonce": "…", "deadline": "…", "policyVersion": "1", "purposeHash": "0x…" }
  }
}
```

If the `operationId` was used before, the answer is `200` with that payment's current
status instead, and there is nothing to sign. A retry is a new request: build the text with
a fresh `issuedAt` and sign it again. Keep the `operationId` and every payment field,
including `invoiceReference`, the same.

`types.PaymentIntent` lists these fields in this order, and they are the ones you sign:

| Field | Type |
| --- | --- |
| `agentId` | `uint256` |
| `agentSigner` | `address` |
| `asset` | `address` |
| `payeeId` | `bytes32` |
| `payeeVersion` | `uint64` |
| `proposedRecipient` | `address` |
| `amount` | `uint256` |
| `nonce` | `uint256` |
| `deadline` | `uint256` |
| `policyVersion` | `uint64` |
| `purposeHash` | `bytes32` |

`types` has no `EIP712Domain` entry; libraries derive it from `domain`.

### Which refusals happen where

- **Before anything is signed (step 1 answers 4xx):** a malformed or stale request, a
  credential or key problem, a vault other than the credential's, an amount above the
  platform's per-payment maximum, a supplier the vault has not approved, the vault's
  daily operation allowance, and the stop switch.
- **On chain (status ends `confirmed-denied` with a `reasonCode`):** everything the vault
  contract checks at payment time, such as its per-payment and daily caps, a recipient
  that is not the approved payout, a frozen vault, a revoked or expired mandate, or a low
  balance. No funds move.

Guardian may refuse some of the second group already at step 1 when it can tell in
advance. Handle both outcomes.

### Step 2. Check the intent, then `POST /payment-signatures`

Before signing, check that the intent is what you asked for:

- `domain.name` is `GuardianVault`, `domain.version` is `1`, `domain.chainId` is 400 and
  `domain.verifyingContract` is your vault.
- `message.agentSigner` is your agent's address.
- `message.payeeId` and `message.proposedRecipient` are the ones you sent.
- `message.asset` is the zero address (native MEC) and `message.amount` is your amount in
  wei (MEC × 10^18).

Sign `typedData` with EIP-712 (`signTypedData`; the numeric message fields are strings in
JSON and are `uint` values when signing). Standard libraries produce the canonical
signature the vault needs (low `s`, `v` of 27 or 28). The intent expires at
`message.deadline`, about 10 minutes after it was prepared. Send:

```json
{ "requestHash": "0x…", "signature": "0x…" }
```

The answer is `200`:

```json
{ "operationId": "3f1c…", "status": "submitted", "transactionHash": "0x…", "requestHash": "0x…" }
```

`submitted` means Guardian's relayer sent the transaction. It does not mean the supplier
was paid: the vault decides on chain.

### Payments the owner prepared: `GET /pending-signatures`

The owner can also prepare a payment in the owner console. It then waits for your
signature, and the owner copies nothing to you. List what is waiting (scope `payments`):

```json
{ "requests": [ {
  "operationId": "7a7a.", "status": "awaiting-agent-signature", "requestHash": "0x.",
  "payment": { "payeeId": "0x.", "proposedRecipient": "0x.", "amount": "0.0001", "purpose": "Invoice 7" },
  "expiresAt": "2026-12-19T12:00:00.000Z",
  "typedData": { "domain": { }, "types": { }, "primaryType": "PaymentIntent", "message": { } }
} ] }
```

Only your vault's payments for your agent are listed, and only before they expire (10
minutes after the owner prepared them). Check `typedData.message` against `payment` as in
step 1 (vault, chain, your key, native asset, payee, recipient, amount, `purposeHash` of
`purpose`, deadline), then sign and send it as in step 2. The MCP server's
`confirm_pending_payment` tool does this for you.

### Step 3. `GET /payments/{operationId}`

Poll every few seconds until the status is final. Guardian reconciles the status with the
chain each time you ask.

| Status | Meaning | Final |
| --- | --- | --- |
| `awaiting-agent-signature` | Prepared, waiting for step 2 | no |
| `relaying`, `submitted`, `confirming` | Sent, waiting for confirmations | no |
| `submission-unknown` | Guardian lost contact while sending; it will reconcile. Keep polling. | no |
| `confirmed-executed` | The vault paid the supplier | yes |
| `confirmed-denied` | The vault refused; see `reasonCode`. No funds moved. | yes |
| `held` | The amount is at or above the owner's review threshold; the owner must approve before the intent deadline. No funds moved yet. | yes, for the agent; check again later |
| `confirmed-executed` after `held` | The owner approved and paid the hold. `transactionHash` stays the held request; `settlementTransactionHash` is the transaction that paid | yes |
| `held-declined` | The owner declined the hold. No funds moved. | yes |
| `held-expired-unclosed` | The hold reached its deadline before it was paid, so it can no longer pay. No funds moved. The vault still stores it as open until someone calls `closeExpiredHold` (anyone can; the owner console has a button). Then it becomes `held-expired`. | yes, for the agent |
| `held-expired` | The hold reached its deadline without being paid and was closed on chain. No funds moved. | yes |
| `expired-unsigned` | The payment was prepared but not signed before its deadline (10 minutes). Nothing was sent and no funds moved. To pay, start a new payment with a new `operationId`. | yes |
| `expired-signed` | You signed, but the intent deadline passed before Guardian reserved a relayer nonce or sent a transaction. Nothing was sent and no funds moved. To pay, start a new operation. A signed payment that already holds a relayer nonce does not expire: retry it with the same `operationId`, and the vault records the outcome (reason 5 if the intent has expired). | yes |
| `reverted`, `cancelled` | The observed transaction reverted or was cancelled. Check the operation before retrying. | yes |
| `dropped`, `replaced`, `orphaned`, `ambiguous`, `failed` | The operation needs reconciliation. Do not assume no payment occurred or create a new operation until its chain history is resolved. | yes for the client wait |

`reasonCode` values include 1 vault frozen, 2 mandate revoked, 3 mandate expired, 8 payee
not approved, 10 recipient is not the approved payout, 12 over the per-payment cap, 13 over
the daily cap and 14 vault balance too low. The full list is in
`web/shared/reason-codes.json`.

### Step 4. `GET /receipts/{txHash}`

The verifier's evidence for a payment from your vault: the vault's decision event, the
intent it checked, the payee record at decision time and the funds movement, all read
from the chain. `transaction.to` is the vault, `decision` is `PaymentExecuted`,
`PaymentDenied` or `PaymentHeld`, and `status` is `confirmed-executed`,
`confirmed-denied` or `held` once final (`pending` or `confirming` before). A transaction
from another vault answers 404. Anyone can check the same transaction without a credential
at `GET /api/verify/decisions/{txHash}` on the same deployment.

## Reading limits and suppliers (scope `status`)

Two read-only routes show what the chain says about your vault. Neither changes anything,
and neither takes a vault parameter: they answer for the credential's own vault.

`GET /vault` returns the vault, `chainId`, `asset` (`symbol`, `decimals`), `frozen`,
`balance`, `perPaymentCap`, `dailyCap`, `spentToday`, `dailyResetsAt`, `reviewThreshold`
and `mandate` (`mandateId`, `agentId`, `signer`, `expiresAt`, `status`). Amounts are
decimal strings in base units (wei for the native asset), all read at one block.
`spentToday` is the vault's own count for the current UTC day, so the room left today is
`dailyCap - spentToday`, and `dailyResetsAt` is the start of the next UTC day. A payment
held for owner review counts only after the owner approves it and it is paid.
`reviewThreshold` is the amount at or above which a payment is held; `null` means no
threshold is set, or the vault build does not have one. `mandate.status` is `active`, or
`frozen` while the owner has frozen the vault (the response is still 200).

`GET /suppliers/{displayId}`, where `displayId` is the 32-byte payee ID (`0x` and 64 hex
digits), returns `{ displayId, known, status, approvedAddress, version }`. `status` is
`active`, `inactive` (the owner revoked the supplier) or `unknown`. An ID this vault has
never approved answers 200 with `known: false`, `status: "unknown"` and null
`approvedAddress` and `version`. `approvedAddress` is the payout address the vault pays,
and is `null` unless the supplier is `active`. A malformed ID answers 400. The route reveals
nothing about other suppliers or the owner.

Both answer with the usual errors, including 403 `scope_missing` for a credential without
`status`, and 403 `mandate_inactive` when the mandate is no longer the vault's active one.

## Proposals from invoices (optional)

`POST /proposals` with a synthetic invoice:

```json
{
  "operationId": "<new UUID>",
  "proposalInput": {
    "documentText": "Invoice 42 …",
    "supplierDisplayId": "0x<the approved supplier's payee ID>",
    "currencyLabel": "MEC",
    "decimals": 18
  }
}
```

`supplierDisplayId` is the payee ID of the approved supplier you expect the invoice to be
from. The model is instructed to extract a payment only when the invoice shows that ID,
a payout address and an amount. Guardian then checks the proposal against the invoice
text and rejects it (`invalid_output` with a validation code) unless:

- `currencyLabel` is a currency code such as `MEC` (`invalid_currency_label` otherwise);
- the invoice contains `supplierDisplayId` (line breaks inside the ID are ignored) and
  no other ID labelled "Supplier ID", "Payee ID" or "Vendor ID" (`supplier_not_in_invoice`,
  `conflicting_supplier_id`);
- the amount appears in the invoice tagged with `currencyLabel`, such as `0.5 MEC` or
  `MEC 0.5` (`amount_not_in_settlement_currency`), and no total on the invoice in that
  currency states a different amount (`conflicting_settlement_total`);
- the purpose and payout address appear in the invoice.

These checks catch a model that picks the wrong number, such as a quantity or a price in
another currency. They do not catch an invoice that itself states a wrong amount or
address, so review every field.

`documentText` is at most 12,000 characters. The text is sent to Guardian's model
provider, so use test invoices only. Each proposal counts against the vault owner's daily
model budget. The answer (`202`) is a job:

```json
{ "jobId": "…", "operationId": "…", "status": "proposal-ready", "proposal": { … }, "errorCode": null, "createdAt": "…", "updatedAt": "…" }
```

While `status` is `queued` or `processing`, poll `GET /proposals/{jobId}`. A proposal only
suggests a payment. To pay, the agent still makes the two signed calls above.

## Browser pairing, connection and disconnect (local MCP login)

The `guardian-agent-mcp` login uses these routes so the owner never copies a credential. The
pairing routes are under `/api/mcp` and `/api/owner/mcp`, not `/api/v1/agent`. They answer 404
with code `pairing_unavailable` unless the Worker variable `GUARDIAN_MCP_PAIRING` is
`enabled` (see [`deployment.md`](deployment.md#runtime-flags)). Every response is private and
non-cacheable. No log line or error body holds a device code, a pairing code or a credential.

1. `POST /api/mcp/pair/start` with `{ signer, deviceLabel, scopes }` returns
   `{ deviceCode, humanCode, verificationUrl, expiresAt, intervalSeconds }`. The signer is the
   public address of the local agent key. `status` is always granted. The device code stays in
   the local process; only SHA-256 digests of both codes are stored. An attempt lasts 10
   minutes. `start` is unauthenticated, so it never cancels another attempt or revokes a
   credential. When the same signer later completes a signed exchange, Guardian revokes that
   signer's earlier pairing credentials that were never used, which recovers from a credential
   lost in transit.
2. The owner opens `verificationUrl` (`/connect/mcp`), compares the code and signer with what
   the terminal shows, signs in with the owner wallet and chooses a vault. Looking at the code
   (`GET /api/owner/mcp/attempt?code=`) changes nothing, and an unknown or expired code gets
   the same 404.
3. `POST /api/owner/mcp/decision` with `{ attemptId, decision, vault, scopes, days }` needs the
   owner session, the page origin and ownership of the vault. Approval requires a factory
   vault (not the original hosted vault) with exactly one active mandate whose signer is the
   attempt's signer and whose agent is the vault's selected agent. The owner may reduce the
   requested scopes, never add to them. `days` is 1 to 30 and never outlasts the mandate. The
   response holds no credential.
4. `POST /api/mcp/pair/exchange` with `{ deviceCode, signer }` answers 200 with `pending`,
   `slow_down`, `denied`, `expired` or `consumed`. Poll no faster than `intervalSeconds`. After
   approval it returns `{ status: "challenge", challenge: { message } }`. Sign the message with
   the signer key and post again with `signature`. Guardian checks that the signature recovers
   to the signer, that the challenge is unexpired and unused, and that the mandate is still the
   vault's one active, selected mandate. It then marks the attempt consumed and inserts one
   credential in a single D1 batch, and answers `{ status: "approved", credential, vault,
   chainId, mandateId, scopes, credentialId, expiresAt }`. Parallel requests and retries never
   mint a second credential. The vault's five-credential cap applies; a full vault answers 409
   `too_many_credentials` and the attempt stays approved until the owner frees a slot.
5. `GET /api/v1/agent/connection` (any scope, always on) returns `{ vault, chainId, mandateId,
   signer, scopes, expiresAt, status }`. `status` is `active`, `expired`, `revoked` or
   `mandate_inactive`. An unknown credential gets 401.
6. `POST /api/v1/agent/disconnect` (always on) revokes only the presented credential and
   answers `{ revoked: true }`. It works when the mandate is inactive, repeats safely, and
   leaves the on-chain mandate and every other credential alone.

Pairing errors use the same `{ error, code }` shape. Codes that appear here: `pairing_unavailable`
(404), `invalid_code` (400), `signature_invalid` (400), `challenge_expired` (400),
`scope_expansion` (400), `already_decided` and `attempt_expired` (409), `legacy_vault` (403),
`signer_mismatch`, `no_active_mandate`, `mandate_conflict`, `mandate_unavailable`,
`agent_not_selected`, `mandate_inactive` and `too_many_credentials` (409), `rate_limited` (429).

## Errors

| Status | `code` | What to do |
| --- | --- | --- |
| 400 | `invalid_request` | Fix the request. A stale `issuedAt` is also 400, and so is a new payment request without `invoiceReference`. |
| 401 | `credential_invalid` | The credential is missing, wrong, expired, revoked or rotated. Ask the owner for a new one. |
| 401 | `signature_invalid` | The request signature does not recover to a key. Check the request text byte for byte. |
| 403 | `scope_missing` | The credential lacks the route's scope. |
| 403 | `wrong_vault` | The body names another vault than the credential's. |
| 403 | `mandate_inactive` | Your mandate was revoked, replaced or expired. Ask the owner to enroll you again. |
| 403 | `forbidden` | The key is not this vault's active agent, or the vault is not recognised. |
| 404 | `not_found` | No such payment, receipt or proposal for your vault. |
| 409 | `mandate_conflict` | The vault has more than one active mandate. The owner must revoke the extras. |
| 409 | `conflict` | The payment was already signed, the intent expired, or the `operationId` is taken. |
| 409 | `DUPLICATE_INVOICE` | Another operation holds this invoice reference for the same supplier. `existingOperationId` and `existingStatus` name it; check its status instead of paying again. |
| 413 | `too_large` | The body is too large. |
| 429 | `rate_limited` | Wait a minute. Limits: 60 requests a minute per credential and 30 a minute per client network; the vault's daily payment allowance (shared with the owner) also answers 429. |
| 503 | `unavailable` | Payments are paused by the operator, or a service is down. Retry later with the same `operationId`. |

## Versioning

- `/api/v1/agent` keeps its request and response shapes. New optional response fields and
  new routes can be added to v1. Removing or changing a field, or changing what a field
  means, needs `/api/v2`.
- Both versions would run side by side for at least 90 days, announced in the
  release history in [`deployment.md`](deployment.md#release-history).
- The unversioned `/api/agent/payment-requests` and `/api/agent/payment-signatures` are aliases of the v1 routes and need a credential too.

## If something is exposed

- **The credential:** ask the owner to revoke or rotate it on the owner page. A payment
  still needs your key, so a credential alone cannot pay.
- **The agent key:** ask the owner to revoke your mandate (Agent mandates → Revoke). That
  stops every unsent intent and every credential for it. Funds stay in the vault.
