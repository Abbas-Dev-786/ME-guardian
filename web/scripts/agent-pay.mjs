import { randomUUID } from "node:crypto"
import { privateKeyToAccount } from "viem/accounts"
import { createGuardianAgent } from "../shared/agent-client.mjs"

// Example user-managed agent: requests one payment from its vault through the
// agent API v1 and waits for the result.
//
//   AGENT_KEY=0x... AGENT_CREDENTIAL=gak_... node web/scripts/agent-pay.mjs \
//     --url https://guardian-verifier-staging.abbasbhp787.workers.dev \
//     --vault 0xVault --payee 0xPayeeId --recipient 0xPayout \
//     --amount 0.0001 --purpose "Invoice 42" --invoice INV-42
//
// The key stays in this process. The credential comes from the owner page.
// Guardian checks both; the vault's own limits decide whether it pays.
// --invoice is the supplier's invoice number: Guardian refuses a second live
// payment for the same invoice. Reuse --operation to retry the same payment.
const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const key = process.env.AGENT_KEY
if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
  throw new Error("Set AGENT_KEY to the agent's private key")
if (!process.env.AGENT_CREDENTIAL)
  throw new Error("Set AGENT_CREDENTIAL to the agent credential (gak_...)")
for (const name of [
  "url",
  "vault",
  "payee",
  "recipient",
  "amount",
  "purpose",
  "invoice",
])
  if (!option(name)) throw new Error(`Pass --${name}`)
const agent = createGuardianAgent({
  baseUrl: option("url"),
  vault: option("vault"),
  credential: process.env.AGENT_CREDENTIAL,
  account: privateKeyToAccount(key),
})
const submitted = await agent.requestPayment({
  operationId: option("operation") || randomUUID(),
  payeeId: option("payee"),
  proposedRecipient: option("recipient"),
  amount: option("amount"),
  purpose: option("purpose"),
  invoiceReference: option("invoice"),
})
console.log(
  JSON.stringify(await agent.waitForPayment(submitted.operationId), null, 2)
)
