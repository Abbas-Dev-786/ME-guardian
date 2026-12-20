import { randomUUID } from "node:crypto"
import { getAddress, recoverTypedDataAddress } from "viem"
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import {
  paymentIntentDigest,
  paymentIntentTypes,
} from "../../shared/typed-data.mjs"
import { createChainClient } from "../vaults/access.mjs"
import { d1OwnerDatabase } from "../owner-state.mjs"
import { expireIfUnsigned } from "./unsigned-expiry.mjs"
import { settleMinedRelays } from "./relayer-queue.mjs"
import { PaymentsPaused, paymentsPaused } from "./platform-control.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"
import {
  MandateConflict,
  currentMandates,
  requireOnlyActive,
} from "../vaults/mandates.mjs"

// A user-managed agent returns its signature over the exact intent the app
// prepared. No session is needed: the signature itself proves the agent key,
// and it is accepted only for a stored operation, by the mandate's signer, while
// that mandate is the vault's only active one. Anyone holding such a signature
// could submit it to the vault directly anyway; this path adds the app's checks
// and the shared relayer.

const SECP256K1_HALF_ORDER =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

export class SignatureRejected extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = "SignatureRejected"
    this.status = status
  }
}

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

async function relay(env, operationId, owner) {
  const binding = env.GUARDIAN_RELAYER
  if (!binding?.fetch || !env.GUARDIAN_RELAYER_SERVICE_TOKEN)
    throw new Error("Private payment service unavailable")
  const response = await binding.fetch("https://guardian.internal/relay", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.GUARDIAN_RELAYER_SERVICE_TOKEN}`,
    },
    body: JSON.stringify({ operationId, owner }),
  })
  if (!response.ok) throw new Error("Private payment service unavailable")
  return response.json()
}

export async function submitAgentSignature({
  env,
  config,
  input,
  credential = null,
  client = createChainClient(config),
  now = Date.now,
}) {
  if (
    typeof input?.requestHash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(input.requestHash) ||
    typeof input?.signature !== "string" ||
    !/^0x[0-9a-f]{130}$/i.test(input.signature)
  )
    throw new SignatureRejected(
      "A request hash and a 65-byte signature are required"
    )
  // The vault recovers with OpenZeppelin ECDSA, which accepts only low-s
  // signatures with v of 27 or 28. Refuse anything else before storing it, so
  // a signature the vault would reject can never be attached to an operation.
  const s = BigInt(`0x${input.signature.slice(66, 130)}`)
  const v = Number.parseInt(input.signature.slice(130, 132), 16)
  if (s > SECP256K1_HALF_ORDER || (v !== 27 && v !== 28))
    throw new SignatureRejected(
      "Use a canonical signature (low s, v of 27 or 28)"
    )
  const db = env.GUARDIAN_IDENTITY_DB
  const paused = await paymentsPaused(db)
  if (paused)
    throw new SignatureRejected(new PaymentsPaused(paused.reason).message, 503)
  const row = await db
    .prepare(
      "SELECT * FROM payment_operations WHERE request_hash=? AND status='signing-requested' AND signature IS NULL"
    )
    .bind(input.requestHash.toLowerCase())
    .first()
  if (!row || !row.vault_address || !row.intent_json)
    throw new SignatureRejected("No payment is waiting for this signature", 404)
  if (Number(row.chain_id) !== config.chainId)
    throw new SignatureRejected("No payment is waiting for this signature", 404)
  // With an agent credential (API v1) only that credential's vault and agent
  // can sign, and another vault's payment looks the same as a missing one.
  if (
    credential &&
    (getAddress(row.vault_address) !== credential.vault ||
      String(row.agent_id) !== credential.agentId)
  )
    throw new SignatureRejected("No payment is waiting for this signature", 404)
  if ((await client.getChainId()) !== config.chainId)
    throw new Error("Configured RPC chain mismatch")

  const platform = platformFromEnvironment(env, config.chainId)
  let tenant
  try {
    tenant = await verifyTenantVault(
      client,
      platform,
      getAddress(row.vault_address)
    )
  } catch (error) {
    if (error instanceof RejectedVault)
      throw new SignatureRejected("Vault is not recognised", 403)
    throw error
  }
  if (
    tenant.source === "legacy" ||
    tenant.owner !== getAddress(row.owner_address)
  )
    throw new SignatureRejected(
      "This vault does not take agent signatures",
      403
    )
  const legacy = env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, config.chainId)
    : null
  const deployment = deploymentForTenant(platform, legacy, tenant)

  const intent = parseIntent(row.intent_json)
  if (
    paymentIntentDigest(
      config.chainId,
      deployment.vault,
      intent
    ).toLowerCase() !== row.request_hash.toLowerCase()
  )
    throw new Error("Stored intent does not match its request hash")
  if (row.agent_id && String(intent.agentId) !== row.agent_id)
    throw new Error("Stored intent names another agent")
  const recovered = getAddress(
    await recoverTypedDataAddress({
      domain: {
        name: "GuardianVault",
        version: "1",
        chainId: config.chainId,
        verifyingContract: deployment.vault,
      },
      types: paymentIntentTypes,
      primaryType: "PaymentIntent",
      message: intent,
      signature: input.signature,
    })
  )
  const latest = await client.getBlock({ blockTag: "latest" })
  if (intent.deadline <= BigInt(latest.timestamp)) {
    // Record the end of the operation, so its status stops saying it waits
    // for a signature.
    await expireIfUnsigned({
      db: d1OwnerDatabase(db),
      row,
      client,
      vault: deployment.vault,
      chainNow: BigInt(latest.timestamp),
    })
    throw new SignatureRejected("This payment intent has expired", 409)
  }
  const mandate = await client.readContract({
    address: deployment.passportRegistry,
    abi: passportAbi,
    functionName: "getMandate",
    args: [intent.agentId],
  })
  if (
    recovered !== getAddress(intent.agentSigner) ||
    recovered !== getAddress(mandate.signer) ||
    getAddress(mandate.vault) !== deployment.vault ||
    getAddress(mandate.owner) !== tenant.owner ||
    mandate.revoked
  )
    throw new SignatureRejected(
      "The signature is not from this vault's agent",
      403
    )
  const start = await db
    .prepare(
      "SELECT created_block FROM tenant_vaults WHERE chain_id = ? AND vault_address = ?"
    )
    .bind(config.chainId, deployment.vault.toLowerCase())
    .first()
  if (!start) throw new Error("Vault record unavailable")
  const { mandates } = await currentMandates({
    client,
    db,
    chainId: config.chainId,
    passportRegistry: deployment.passportRegistry,
    vault: deployment.vault,
    fromBlock: Number(start.created_block),
    confirmations: config.confirmations || 1,
  })
  try {
    requireOnlyActive(mandates, intent.agentId)
  } catch (error) {
    if (error instanceof MandateConflict)
      throw new SignatureRejected(error.message, 409)
    throw error
  }

  // Attach the signature once. A concurrent or repeated submission finds the
  // row already moved on and gets its current state instead.
  const token = randomUUID()
  const claimed = await db
    .prepare(
      "UPDATE payment_operations SET signature=?,status='relaying',processing_token=?,updated_at=? " +
        "WHERE operation_id=? AND owner_address=? AND status='signing-requested' AND signature IS NULL AND request_hash=? RETURNING operation_id"
    )
    .bind(
      input.signature.toLowerCase(),
      token,
      now(),
      row.operation_id,
      row.owner_address,
      row.request_hash
    )
    .first()
  if (!claimed)
    throw new SignatureRejected("This payment was already signed", 409)
  let relayed
  try {
    await settleMinedRelays({
      env,
      client,
      chainId: config.chainId,
      confirmations: config.confirmations || 1,
      owner: row.owner_address,
      vault: row.vault_address,
    })
    relayed = await relay(env, row.operation_id, row.owner_address)
  } catch {
    await db
      .prepare(
        "UPDATE payment_operations SET status=CASE WHEN signed_raw_tx IS NOT NULL OR relayer_nonce IS NOT NULL THEN 'submission-unknown' ELSE 'signed' END,updated_at=? WHERE operation_id=? AND owner_address=? AND processing_token=? AND status='relaying'"
      )
      .bind(now(), row.operation_id, row.owner_address, token)
      .run()
    throw new Error("Relay failed")
  }
  await db
    .prepare(
      "UPDATE payment_operations SET status=?,tx_hash=COALESCE(?,tx_hash),relayer_nonce=COALESCE(?,relayer_nonce),updated_at=? WHERE operation_id=? AND owner_address=? AND processing_token=? AND status IN ('relaying','submission-unknown')"
    )
    .bind(
      relayed.status,
      relayed.transactionHash || null,
      relayed.nonce || null,
      now(),
      row.operation_id,
      row.owner_address,
      token
    )
    .run()
  return {
    operationId: row.operation_id,
    status: relayed.status,
    transactionHash: relayed.transactionHash || null,
    requestHash: row.request_hash,
  }
}
