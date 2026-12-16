import { randomUUID } from "node:crypto"
import { privateKeyToAccount } from "viem/accounts"
import { requestPayment } from "../shared/agent-client.mjs"

// Example user-managed agent: requests one payment from its vault.
//
//   AGENT_KEY=0x... node web/scripts/agent-pay.mjs \
//     --url https://guardian-verifier-staging.abbasbhp787.workers.dev \
//     --vault 0xVault --payee 0xPayeeId --recipient 0xPayout \
//     --amount 0.0001 --purpose "Invoice 42"
//
// The key stays in this process. Guardian checks that it is the vault's
// selected active agent; the vault's own limits decide whether it pays.
const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const key = process.env.AGENT_KEY
if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
  throw new Error("Set AGENT_KEY to the agent's private key")
for (const name of ["url", "vault", "payee", "recipient", "amount", "purpose"])
  if (!option(name)) throw new Error(`Pass --${name}`)
const result = await requestPayment({
  baseUrl: option("url").replace(/\/$/, ""),
  vault: option("vault"),
  account: privateKeyToAccount(key),
  proposal: {
    operationId: option("operation") || randomUUID(),
    payeeId: option("payee"),
    proposedRecipient: option("recipient"),
    amount: option("amount"),
    purpose: option("purpose"),
  },
})
console.log(JSON.stringify(result, null, 2))
