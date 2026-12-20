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
import { paymentOperationContext } from "./cloudflare-worker-context.mjs"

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
  // The same object as proposalPayloadHash in cloudflare-owner-route.mjs.
  return createHash("sha256")
    .update(
      JSON.stringify({
        payeeId: payload.payeeId.toLowerCase(),
        proposedRecipient: getAddress(payload.proposedRecipient).toLowerCase(),
        amount: payload.amount,
        purpose: payload.purpose,
        ...(payload.invoiceReference === undefined
          ? {}
          : { invoiceReference: payload.invoiceReference }),
      })
    )
    .digest("hex")
}

export async function persistSignerSignature(
  db,
  row,
  operationId,
  owner,
  signature
) {
  if (!row.processing_token)
    throw new Error("Payment operation lease is missing")
  return db
    .prepare(
      "UPDATE payment_operations SET signature=?,status='signed',updated_at=? WHERE operation_id=? AND owner_address=? AND status='signing-requested' AND signature IS NULL AND processing_token=? AND request_hash=? AND intent_json=? AND prepared_block_hash=?"
    )
    .bind(
      signature,
      Date.now(),
      operationId.toLowerCase(),
      getAddress(owner).toLowerCase(),
      row.processing_token,
      row.request_hash,
      row.intent_json,
      row.prepared_block_hash
    )
    .run()
}

export async function signPersistedOperation(env, { operationId, owner }) {
  if (operationId === "signer-address")
    return {
      address: privateKeyToAccount(env.GUARDIAN_AGENT_PRIVATE_KEY?.trim())
        .address,
    }
  if (
    !/^[0-9a-f-]{36}$/i.test(operationId || "") ||
    !/^0x[0-9a-f]{40}$/i.test(owner || "")
  )
    throw new Error("Invalid operation identity")
  const privateKey = env.GUARDIAN_AGENT_PRIVATE_KEY?.trim()
  if (!privateKey)
    throw new Error("Agent key is not configured in signer service")
  const db = env.GUARDIAN_IDENTITY_DB
  try {
    const account = privateKeyToAccount(privateKey)
    const row = await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .bind(operationId.toLowerCase(), getAddress(owner).toLowerCase())
      .first()
    if (!row || !row.intent_json || !row.payload_json || !row.request_hash)
      throw new Error("Prepared payment operation is unavailable")
    const context = await paymentOperationContext(env, { row, owner })
    // The hosted signer holds one agent key. Tenants sign with their own
    // external signer (D2), so it never signs for a factory-created vault.
    if (context.tenant && context.tenant.source !== "legacy")
      throw new Error("The hosted signer serves only the legacy vault")
    if (
      row.signature &&
      [
        "signed",
        "relaying",
        "submitted",
        "confirming",
        "confirmed-executed",
        "confirmed-denied",
        "held",
        "held-expired-unclosed",
        "held-declined",
        "held-expired",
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
    const activeAgent = await db
      .prepare(
        "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
      )
      .bind(getAddress(owner))
      .first()
    const agentId = activeAgent?.setting_value || env.GUARDIAN_AGENT_ID
    if (
      !agentId ||
      BigInt(agentId) !== intent.agentId ||
      intent.amount !== exactBaseUnits(payload.amount, decimals)
    )
      throw new Error(
        "Stored proposal does not match the current payment mandate or asset precision"
      )
    const maximum = env.GUARDIAN_PAYMENT_MAX_BASE_UNITS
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
      const saved = await persistSignerSignature(
        db,
        row,
        operationId,
        owner,
        signature
      )
      if (Number(saved.meta.changes) !== 1) {
        const current = await db
          .prepare(
            "SELECT signature,request_hash,intent_json,prepared_block_hash,processing_token FROM payment_operations WHERE operation_id=? AND owner_address=?"
          )
          .bind(operationId.toLowerCase(), getAddress(owner).toLowerCase())
          .first()
        if (
          current?.signature !== signature ||
          current.processing_token !== row.processing_token ||
          current.request_hash !== row.request_hash ||
          current.intent_json !== row.intent_json ||
          current.prepared_block_hash !== row.prepared_block_hash
        )
          throw new Error("Payment operation changed during signing")
      }
    }
    return { status: "signed" }
  } finally {
    // D1 connections are managed by the Worker runtime.
  }
}
