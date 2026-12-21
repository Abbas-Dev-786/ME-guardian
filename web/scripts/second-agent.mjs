import { randomUUID } from "node:crypto"
import { createPublicClient, http } from "viem"
import { exactBaseUnits } from "../shared/asset-amount.mjs"
import { createGuardianClient } from "../shared/guardian-client.mjs"

function required(name) {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

const live = process.argv.includes("--live")
const chainId = Number(required("GUARDIAN_SECOND_AGENT_CHAIN_ID"))
const vault = required("GUARDIAN_SECOND_AGENT_VAULT")
const passportRegistry = required("GUARDIAN_SECOND_AGENT_PASSPORT")
const rpcUrl = new URL(required("GUARDIAN_SECOND_AGENT_RPC_URL"))
if (rpcUrl.protocol !== "https:")
  throw new Error("Use an HTTPS testnet RPC URL")
if (chainId !== 400)
  throw new Error("This example only permits ME testnet chain 400")

const agentId = required("GUARDIAN_SECOND_AGENT_ID")
const agentSigner = required("GUARDIAN_SECOND_AGENT_SIGNER")
const payeeId = required("GUARDIAN_SECOND_AGENT_PAYEE_ID")
const proposedRecipient = required("GUARDIAN_SECOND_AGENT_RECIPIENT")
const amount = required("GUARDIAN_SECOND_AGENT_AMOUNT")
const purpose = required("GUARDIAN_SECOND_AGENT_PURPOSE")
// The owner payment route requires the supplier's invoice number.
const invoiceReference = required("GUARDIAN_SECOND_AGENT_INVOICE_REFERENCE")
const assetDecimals = Number(required("GUARDIAN_SECOND_AGENT_ASSET_DECIMALS"))
const publicClient = createPublicClient({ transport: http(rpcUrl.href) })

const client = createGuardianClient({
  deployment: { chainId, vault, passportRegistry },
  assetDecimals,
  agentId,
  agentSigner,
  publicClient,
  signerBoundary: async () => {
    throw new Error(
      "The live owner API performs signing on the restricted service"
    )
  },
  relayerBoundary: async () => {
    throw new Error(
      "The live owner API performs relaying on the restricted service"
    )
  },
  receiptReader: async (transactionHash) => ({ transactionHash }),
})
const prepared = await client.preparePaymentIntent({
  payeeId,
  proposedRecipient,
  amount,
  purpose,
})

if (!live) {
  console.log(
    JSON.stringify(
      {
        mode: "dry-run",
        chainId,
        vault,
        agentId,
        payeeId: prepared.intent.payeeId,
        proposedRecipient: prepared.intent.proposedRecipient,
        expectedPayeeAddress: prepared.expectedPayeeAddress,
        recipientMatches: prepared.recipientMatches,
        amountBaseUnits: prepared.intent.amount.toString(),
        requestHash: prepared.requestHash,
        sourceBlock: prepared.sourceBlock,
        submitted: false,
      },
      null,
      2
    )
  )
  process.exit(0)
}

if (
  process.env.GUARDIAN_SECOND_AGENT_LIVE_CONFIRM !==
  "I_UNDERSTAND_TESTNET_TRANSFER"
)
  throw new Error(
    "Set the explicit testnet transfer confirmation before --live"
  )
const origin = new URL(required("GUARDIAN_SECOND_AGENT_ORIGIN"))
if (origin.protocol !== "https:")
  throw new Error("Use the deployed HTTPS origin")
const sessionCookie = required("GUARDIAN_SECOND_AGENT_SESSION_COOKIE")
if (!/^[\w-]{43}$/.test(sessionCookie))
  throw new Error("Owner session cookie is malformed")
const operationId = randomUUID()
console.log(
  `Second-agent proposal: ${prepared.intent.amount} base units to ${prepared.intent.proposedRecipient}`
)
console.log(`Configured approved payee: ${prepared.expectedPayeeAddress}`)
console.log(`Operation ID: ${operationId}`)
console.log("Type SUBMIT to send this owner-authorized ME testnet payment:")
const answer = await new Promise((resolve) => {
  process.stdin.setEncoding("utf8")
  process.stdin.once("data", (value) => resolve(value.trim()))
})
if (answer !== "SUBMIT") throw new Error("Submission cancelled")

const response = await fetch(new URL("/api/owner/payment-operations", origin), {
  method: "POST",
  headers: {
    cookie: `guardian_session=${sessionCookie}`,
    origin: origin.origin,
    "content-type": "application/json",
    "idempotency-key": operationId,
  },
  body: JSON.stringify({
    operationId,
    payeeId,
    proposedRecipient,
    amount,
    purpose,
    invoiceReference,
  }),
  signal: AbortSignal.timeout(45_000),
})
const result = await response.json().catch(() => ({}))
if (!response.ok)
  throw new Error(`Owner payment route returned HTTP ${response.status}`)
let operation = result
for (let attempt = 0; attempt < 60 && !operation.transactionHash; attempt++) {
  if (
    ["confirmed-executed", "confirmed-denied", "reverted", "failed"].includes(
      operation.status
    )
  )
    break
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const statusResponse = await fetch(
    new URL(
      `/api/owner/payment-operations?operationId=${encodeURIComponent(operationId)}`,
      origin
    ),
    {
      headers: { cookie: `guardian_session=${sessionCookie}` },
      cache: "no-store",
    }
  )
  if (!statusResponse.ok)
    throw new Error("Could not reconcile the second-agent operation")
  operation = await statusResponse.json()
}
let evidence = null
if (operation.transactionHash) {
  const evidenceResponse = await fetch(
    new URL(`/api/verify/decisions/${operation.transactionHash}`, origin),
    { cache: "no-store" }
  )
  if (!evidenceResponse.ok)
    throw new Error("Wallet-free verifier could not read the receipt")
  evidence = await evidenceResponse.json()
  if (
    evidence.intent?.payeeId?.toLowerCase() !== payeeId.toLowerCase() ||
    evidence.intent?.proposedRecipient?.toLowerCase() !==
      proposedRecipient.toLowerCase() ||
    BigInt(evidence.intent?.amount || "-1") !==
      exactBaseUnits(amount, assetDecimals)
  )
    throw new Error(
      "Verified receipt does not match this second-agent proposal"
    )
}
console.log(
  JSON.stringify(
    {
      operationId,
      status: operation.status,
      requestHash: operation.requestHash,
      transactionHash: operation.transactionHash,
      decision: evidence?.decision || operation.decision,
      reasonCode: evidence?.reasonCode ?? operation.reasonCode,
      verifierUrl: operation.transactionHash
        ? new URL(
            `/verify/decisions/${operation.transactionHash}`,
            origin
          ).toString()
        : null,
    },
    null,
    2
  )
)
