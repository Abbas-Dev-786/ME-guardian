import { createHash } from "node:crypto"
import { getAddress, keccak256, stringToHex, zeroAddress } from "viem"
import { exactBaseUnits } from "../../shared/asset-amount.mjs"
import { privateKeyToAccount } from "viem/accounts"
import {
  paymentIntentTypes,
  paymentIntentDigest,
} from "../../shared/typed-data.mjs"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { openPaymentDatabase } from "./storage.mjs"
import { startWorker } from "./worker-http.mjs"
import { loadWorkerContext } from "./worker-config.mjs"

function parseIntent(value) {
  const intent = JSON.parse(value)
  for (const key of [
    "agentId",
    "payeeVersion",
    "amount",
    "nonce",
    "deadline",
    "policyVersion",
  ])
    intent[key] = BigInt(intent[key])
  return intent
}

function canonicalPayloadHash(payload) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        payeeId: payload.payeeId.toLowerCase(),
        proposedRecipient: getAddress(payload.proposedRecipient).toLowerCase(),
        amount: payload.amount,
        purpose: payload.purpose,
      })
    )
    .digest("hex")
}

function openDb(statePath) {
  return openPaymentDatabase(process.cwd(), statePath).db
}

async function signPersistedOperation({ operationId, owner }) {
  if (operationId === "signer-address") {
    return {
      address: privateKeyToAccount(process.env.GUARDIAN_AGENT_PRIVATE_KEY)
        .address,
    }
  }
  if (
    !/^[0-9a-f-]{36}$/i.test(operationId || "") ||
    !/^0x[0-9a-f]{40}$/i.test(owner || "")
  )
    throw new Error("Invalid operation identity")
  const privateKey = process.env.GUARDIAN_AGENT_PRIVATE_KEY
  if (!privateKey)
    throw new Error("Agent key is not configured in signer service")
  const context = await loadWorkerContext()
  const db = openDb(context.statePath)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS guardian_owner_settings (
      owner_address TEXT NOT NULL, setting_key TEXT NOT NULL, setting_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (owner_address, setting_key)
    )`)
    const account = privateKeyToAccount(privateKey)
    const row = db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId.toLowerCase(), getAddress(owner).toLowerCase())
    if (!row || !row.intent_json || !row.payload_json || !row.request_hash)
      throw new Error("Prepared payment operation is unavailable")
    if (
      row.signature &&
      [
        "signed",
        "relaying",
        "submitted",
        "confirming",
        "confirmed-executed",
        "confirmed-denied",
      ].includes(row.status)
    )
      return { status: row.status }
    if (row.status !== "signing-requested")
      throw new Error("Operation is not eligible for agent signing")
    const intent = parseIntent(row.intent_json)
    const payload = JSON.parse(row.payload_json)
    if (canonicalPayloadHash(payload) !== row.payload_hash)
      throw new Error("Persisted proposal binding failed")
    if (
      intent.payeeId.toLowerCase() !== payload.payeeId.toLowerCase() ||
      getAddress(intent.proposedRecipient) !==
        getAddress(payload.proposedRecipient) ||
      intent.purposeHash.toLowerCase() !==
        keccak256(stringToHex(payload.purpose)).toLowerCase() ||
      paymentIntentDigest(
        context.chainId,
        context.deployment.vault,
        intent
      ).toLowerCase() !== row.request_hash.toLowerCase()
    )
      throw new Error("Persisted payment intent does not match the proposal")

    const [latest, blockOwner, vaultAsset, passportAddress, mandate] =
      await Promise.all([
        context.client.getBlock({ blockTag: "latest" }),
        context.client.readContract({
          address: context.deployment.vault,
          abi: vaultAbi,
          functionName: "owner",
        }),
        context.client.readContract({
          address: context.deployment.vault,
          abi: vaultAbi,
          functionName: "supportedAsset",
        }),
        context.client.readContract({
          address: context.deployment.vault,
          abi: vaultAbi,
          functionName: "passportRegistry",
        }),
        context.client.readContract({
          address: context.deployment.passportRegistry,
          abi: passportAbi,
          functionName: "getMandate",
          args: [intent.agentId],
        }),
      ])
    if (
      getAddress(blockOwner) !== getAddress(owner) ||
      getAddress(owner) !== getAddress(context.expectedOwner)
    )
      throw new Error("Current owner binding failed")
    if (
      getAddress(vaultAsset) !== getAddress(intent.asset) ||
      getAddress(passportAddress) !==
        getAddress(context.deployment.passportRegistry)
    )
      throw new Error("Asset or passport binding failed")
    if (
      getAddress(mandate.owner) !== getAddress(owner) ||
      getAddress(mandate.vault) !== context.deployment.vault ||
      getAddress(mandate.signer) !== getAddress(account.address) ||
      getAddress(intent.agentSigner) !== getAddress(account.address)
    )
      throw new Error("Signer is not the persisted mandate signer")
    if (
      intent.deadline <= BigInt(latest.timestamp) ||
      intent.deadline > BigInt(latest.timestamp) + 600n
    )
      throw new Error("Payment intent deadline is outside the signing window")
    const preparedBlock = BigInt(row.prepared_block)
    const prepared = await context.client.getBlock({
      blockNumber: preparedBlock,
    })
    const [
      preparedOwner,
      preparedAsset,
      preparedPolicy,
      preparedPayee,
      preparedMandate,
    ] = await Promise.all([
      context.client.readContract({
        address: context.deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
        blockNumber: preparedBlock,
      }),
      context.client.readContract({
        address: context.deployment.vault,
        abi: vaultAbi,
        functionName: "supportedAsset",
        blockNumber: preparedBlock,
      }),
      context.client.readContract({
        address: context.deployment.vault,
        abi: vaultAbi,
        functionName: "policyVersion",
        blockNumber: preparedBlock,
      }),
      context.client.readContract({
        address: context.deployment.vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [intent.payeeId],
        blockNumber: preparedBlock,
      }),
      context.client.readContract({
        address: context.deployment.passportRegistry,
        abi: passportAbi,
        functionName: "getMandate",
        args: [intent.agentId],
        blockNumber: preparedBlock,
      }),
    ])
    const decimals =
      getAddress(preparedAsset) === zeroAddress
        ? 18
        : Number(
            await context.client.readContract({
              address: getAddress(preparedAsset),
              abi: [
                {
                  type: "function",
                  name: "decimals",
                  stateMutability: "view",
                  inputs: [],
                  outputs: [{ type: "uint8" }],
                },
              ],
              functionName: "decimals",
              blockNumber: preparedBlock,
            })
          )
    const activeAgent = db
      .prepare(
        "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
      )
      .get(getAddress(owner))
    const agentId = activeAgent?.setting_value || process.env.GUARDIAN_AGENT_ID
    if (
      !agentId ||
      BigInt(agentId) !== intent.agentId ||
      intent.amount !== exactBaseUnits(payload.amount, decimals)
    )
      throw new Error(
        "Stored proposal does not match the current payment mandate or asset precision"
      )
    const maximum = process.env.GUARDIAN_PAYMENT_MAX_BASE_UNITS
    if (
      !maximum ||
      !/^\d+$/.test(maximum) ||
      intent.amount <= 0n ||
      intent.amount > BigInt(maximum)
    )
      throw new Error(
        "Stored amount exceeds the signer service request ceiling"
      )
    if (
      prepared.hash !== row.prepared_block_hash ||
      getAddress(preparedOwner) !== getAddress(owner) ||
      getAddress(preparedAsset) !== getAddress(intent.asset) ||
      getAddress(preparedMandate.owner) !== getAddress(owner) ||
      getAddress(preparedMandate.vault) !== context.deployment.vault ||
      BigInt(preparedPolicy) !== intent.policyVersion ||
      BigInt(preparedPayee[1]) !== intent.payeeVersion ||
      getAddress(preparedMandate.signer) !== getAddress(account.address)
    )
      throw new Error(
        "Prepared chain authority does not match the stored intent"
      )
    if (!row.signature) {
      const signature = await account.signTypedData({
        domain: {
          name: "GuardianVault",
          version: "1",
          chainId: context.chainId,
          verifyingContract: context.deployment.vault,
        },
        types: paymentIntentTypes,
        primaryType: "PaymentIntent",
        message: intent,
      })
      db.exec("BEGIN IMMEDIATE")
      try {
        const saved = db
          .prepare(
            "UPDATE payment_operations SET signature=?,status='signed',updated_at=? WHERE operation_id=? AND owner_address=? AND status='signing-requested' AND signature IS NULL"
          )
          .run(
            signature,
            Date.now(),
            operationId.toLowerCase(),
            getAddress(owner).toLowerCase()
          )
        if (Number(saved.changes) !== 1)
          throw new Error("Payment operation changed during signing")
        db.exec("COMMIT")
      } catch (error) {
        db.exec("ROLLBACK")
        throw error
      }
    }
    return { status: "signed" }
  } finally {
    db.close()
  }
}

const port = Number(process.env.GUARDIAN_SIGNER_PORT || 4311)
if (!process.env.GUARDIAN_AGENT_PRIVATE_KEY)
  throw new Error("Signer role key is missing from its role environment")
const startupSigner = privateKeyToAccount(
  process.env.GUARDIAN_AGENT_PRIVATE_KEY
)
if (
  getAddress(startupSigner.address) ===
  getAddress(process.env.GUARDIAN_EXPECTED_OWNER)
)
  throw new Error("Signer role must be distinct from the owner")
startWorker({
  role: "sign",
  port,
  token: process.env.GUARDIAN_SIGNER_AUTH_TOKEN,
  handler: signPersistedOperation,
})
