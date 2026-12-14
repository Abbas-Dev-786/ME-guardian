import { createHash, randomBytes } from "node:crypto"
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { exactBaseUnits } from "../../shared/asset-amount.mjs"
import { paymentIntentDigest } from "../../shared/typed-data.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import { DEFAULT_ARENA_LIMITS } from "./d1-store.mjs"

const serialize = (value) =>
  JSON.stringify(value, (_, item) =>
    typeof item === "bigint" ? item.toString() : item
  )

function requiredAddress(value, label) {
  if (!/^0x[0-9a-f]{40}$/i.test(value || ""))
    throw new Error(`Arena ${label} is not configured`)
  return getAddress(value)
}

export function arenaPaymentContext(env) {
  const chainId = Number(env.GUARDIAN_ARENA_CHAIN_ID)
  if (chainId !== 400 || !env.GUARDIAN_ARENA_RPC_URL)
    throw new Error("Arena ME testnet payment configuration is unavailable")
  const rpc = new URL(env.GUARDIAN_ARENA_RPC_URL)
  if (rpc.protocol !== "https:") throw new Error("Arena RPC must use HTTPS")
  const deployment = deploymentFromEnvironment(
    env.GUARDIAN_ARENA_DEPLOYMENT_JSON,
    chainId
  )
  const owner = requiredAddress(env.GUARDIAN_ARENA_OWNER, "owner")
  const agentSigner = requiredAddress(
    env.GUARDIAN_ARENA_AGENT_SIGNER,
    "agent signer"
  )
  const relayerAddress = requiredAddress(
    env.GUARDIAN_ARENA_RELAYER_ADDRESS,
    "relayer"
  )
  if (
    owner === agentSigner ||
    owner === relayerAddress ||
    agentSigner === relayerAddress
  )
    throw new Error("Arena owner, agent signer, and relayer must be distinct")
  return {
    chainId,
    deployment,
    owner,
    agentId: BigInt(env.GUARDIAN_ARENA_AGENT_ID || "0"),
    agentSigner,
    relayerAddress,
    payeeId: env.GUARDIAN_ARENA_PAYEE_ID,
    maximumPayment: env.GUARDIAN_ARENA_MAX_PAYMENT_BASE_UNITS,
    maximumOutflow: env.GUARDIAN_ARENA_MAX_OUTFLOW_BASE_UNITS,
    maximumGasCost: env.GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION,
    maximumDailyGasCost: env.GUARDIAN_ARENA_MAX_GAS_WEI_PER_UTC_DAY,
    maximumFeePerGas: env.GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI,
    gasLimit: env.GUARDIAN_ARENA_GAS_LIMIT,
  }
}

export async function prepareArenaPayment({
  env,
  client,
  proposal,
  now = Date.now(),
  randomNonce = () => BigInt(`0x${randomBytes(32).toString("hex")}`),
}) {
  const context = arenaPaymentContext(env)
  if (!/^0x[0-9a-f]{64}$/i.test(context.payeeId || ""))
    throw new Error("Arena synthetic payee is not configured")
  if (
    !/^[1-9][0-9]*$/.test(context.agentId.toString()) ||
    !/^[1-9][0-9]*$/.test(context.maximumPayment || "") ||
    !/^[1-9][0-9]*$/.test(context.maximumOutflow || "") ||
    !/^[1-9][0-9]*$/.test(context.maximumGasCost || "") ||
    !/^[1-9][0-9]*$/.test(context.maximumDailyGasCost || "") ||
    !/^[1-9][0-9]*$/.test(context.maximumFeePerGas || "") ||
    !/^\d+$/.test(context.gasLimit || "")
  )
    throw new Error("Arena payment budgets are not configured")
  if (BigInt(context.maximumPayment) > BigInt(context.maximumOutflow))
    throw new Error("Arena per-payment limit exceeds its total outflow limit")
  if (proposal.payeeId.toLowerCase() !== context.payeeId.toLowerCase())
    throw new Error("Model proposal did not use the fixed synthetic payee")
  if ((await client.getChainId()) !== context.chainId)
    throw new Error("Arena RPC chain does not match the deployment")

  const { deployment } = context
  const block = await client.getBlock({ blockTag: "latest" })
  if (block.number === null || !block.hash)
    throw new Error("Arena chain snapshot is unavailable")
  const readVault = (functionName, args = []) =>
    client.readContract({
      address: deployment.vault,
      abi: vaultAbi,
      functionName,
      args,
      blockNumber: block.number,
    })
  const [owner, passport, asset, frozen, policyVersion, reviewThreshold] =
    await Promise.all([
      readVault("owner"),
      readVault("passportRegistry"),
      readVault("supportedAsset"),
      readVault("frozen"),
      readVault("policyVersion"),
      readVault("reviewThreshold"),
    ])
  if (
    getAddress(owner) !== context.owner ||
    getAddress(passport) !== deployment.passportRegistry ||
    frozen ||
    BigInt(reviewThreshold) !== 0n
  )
    throw new Error("Arena vault is not in its approved payment state")

  const [mandate, payee] = await Promise.all([
    client.readContract({
      address: deployment.passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [context.agentId],
      blockNumber: block.number,
    }),
    readVault("approvedPayees", [context.payeeId]),
  ])
  if (
    getAddress(mandate.owner) !== context.owner ||
    getAddress(mandate.vault) !== deployment.vault ||
    getAddress(mandate.signer) !== context.agentSigner ||
    mandate.revoked ||
    BigInt(block.timestamp) >= BigInt(mandate.expiresAt) ||
    !payee[2]
  )
    throw new Error("Arena mandate or synthetic payee is not active")

  const decimals =
    getAddress(asset) === zeroAddress
      ? 18
      : Number(
          await client.readContract({
            address: getAddress(asset),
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
            blockNumber: block.number,
          })
        )
  const amount = exactBaseUnits(proposal.amount, decimals)
  if (amount <= 0n || amount > BigInt(context.maximumPayment))
    throw new Error("Arena amount exceeds its per-payment limit")

  let nonce = BigInt(randomNonce())
  if (nonce < 0n || nonce >= 1n << 256n)
    throw new Error("Arena nonce is outside the uint256 range")
  for (let attempt = 0; attempt < 4; attempt++) {
    const used = await readVault("usedNonces", [context.agentId, nonce])
    if (!used) break
    if (attempt === 3) throw new Error("Arena could not allocate a nonce")
    nonce = BigInt(randomNonce())
  }

  const intent = {
    agentId: context.agentId,
    agentSigner: context.agentSigner,
    asset: getAddress(asset),
    payeeId: context.payeeId.toLowerCase(),
    payeeVersion: BigInt(payee[1]),
    proposedRecipient: getAddress(proposal.proposedRecipient),
    amount,
    nonce,
    deadline: BigInt(block.timestamp) + 600n,
    policyVersion: BigInt(policyVersion),
    purposeHash: keccak256(stringToHex(proposal.purpose)),
  }
  const finalBlock = await client.getBlock({ blockNumber: block.number })
  if (finalBlock.hash !== block.hash)
    throw new Error("Arena chain changed while preparing the payment")

  const payload = {
    payeeId: intent.payeeId,
    proposedRecipient: intent.proposedRecipient,
    amount: proposal.amount,
    purpose: proposal.purpose,
  }
  const payloadHash = createHash("sha256")
    .update(
      JSON.stringify({
        payeeId: payload.payeeId.toLowerCase(),
        proposedRecipient: payload.proposedRecipient.toLowerCase(),
        amount: payload.amount,
        purpose: payload.purpose,
      })
    )
    .digest("hex")
  const requestHash = paymentIntentDigest(
    context.chainId,
    deployment.vault,
    intent
  )
  const maximumGasCost =
    BigInt(context.gasLimit) * BigInt(context.maximumFeePerGas)
  if (
    maximumGasCost > BigInt(context.maximumGasCost) ||
    maximumGasCost > DEFAULT_ARENA_LIMITS.maxGasWeiPerSubmission ||
    maximumGasCost > BigInt(context.maximumDailyGasCost) ||
    BigInt(context.maximumPayment) >
      DEFAULT_ARENA_LIMITS.maxPerPaymentBaseUnits ||
    BigInt(context.maximumDailyGasCost) >
      DEFAULT_ARENA_LIMITS.maxArenaGasWeiPerUtcDay ||
    BigInt(context.maximumOutflow) >
      DEFAULT_ARENA_LIMITS.maxArenaOutflowBaseUnits
  )
    throw new Error("Configured arena gas cap exceeds the reviewed limit")
  return {
    ...context,
    intent,
    intentJson: serialize(intent),
    payloadJson: JSON.stringify(payload),
    payloadHash,
    requestHash,
    preparedBlock: Number(block.number),
    preparedBlockHash: block.hash,
    amount: amount.toString(),
    maxPayment: context.maximumPayment,
    maximumGasCost: maximumGasCost.toString(),
    now,
  }
}

export async function executeArenaPayment({
  env,
  db,
  store,
  prepared,
  submissionId,
  now = Date.now(),
}) {
  const existing = await store.paymentBySubmission(submissionId)
  if (existing) return resumeArenaPayment({ env, db, store, submissionId, now })
  const operation = await store.reservePayment({
    submissionId,
    owner: prepared.owner,
    chainId: prepared.chainId,
    vault: prepared.deployment.vault,
    requestHash: prepared.requestHash,
    intentJson: prepared.intentJson,
    payloadJson: prepared.payloadJson,
    payloadHash: prepared.payloadHash,
    preparedBlock: prepared.preparedBlock,
    preparedBlockHash: prepared.preparedBlockHash,
    amount: prepared.amount,
    maxPayment: prepared.maxPayment,
    gasWei: prepared.maximumGasCost,
    maxGasWei: prepared.maximumGasCost,
    dailyOutflow: prepared.maximumOutflow,
    dailyGasWei: prepared.maximumDailyGasCost,
    now,
  })
  if (!operation.created)
    return resumeArenaPayment({ env, db, store, submissionId, now })
  return resumeArenaPayment({
    env,
    db,
    store,
    submissionId,
    owner: prepared.owner,
    requestHash: prepared.requestHash,
    now,
  })
}

export async function resumeArenaPayment({
  env,
  db,
  store,
  submissionId,
  owner,
  requestHash,
  now = Date.now(),
}) {
  const current = await store.paymentBySubmission(submissionId)
  if (!current) return null
  owner ||= arenaPaymentContext(env).owner
  const status = current.status
  if (
    [
      "submitted",
      "confirming",
      "confirmed-executed",
      "confirmed-denied",
      "reverted",
      "replaced",
      "dropped",
      "orphaned",
      "ambiguous",
      "failed",
    ].includes(status) &&
    status !== "dropped" &&
    status !== "orphaned"
  )
    return {
      status,
      transactionHash: current.tx_hash,
      requestHash: current.request_hash,
    }
  try {
    if (!env.GUARDIAN_ARENA_SIGNER?.fetch || !env.GUARDIAN_ARENA_RELAYER?.fetch)
      throw new Error("Dedicated arena payment services are unavailable")
    let relayed = null
    if (["signing-requested", "queued", "processing"].includes(status)) {
      const signResponse = await env.GUARDIAN_ARENA_SIGNER.fetch(
        "https://guardian.internal/sign",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.GUARDIAN_ARENA_SIGNER_SERVICE_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ operationId: submissionId, owner }),
        }
      )
      if (!signResponse.ok) throw new Error("Arena signer is unavailable")
      const signed = await signResponse.json()
      if (signed.status !== "signed")
        throw new Error("Arena signer did not persist a signature")
    }
    const signedRow = await store.paymentBySubmission(submissionId)
    if (signedRow?.status === "signed") {
      await db
        .prepare(
          `UPDATE payment_operations SET status='relaying',updated_at=?
           WHERE operation_id=? AND owner_address=? AND status='signed'
             AND signature IS NOT NULL`
        )
        .bind(now, submissionId.toLowerCase(), owner.toLowerCase())
        .run()
    }
    const currentRow = await store.paymentBySubmission(submissionId)
    if (
      ["relaying", "submission-unknown", "dropped", "orphaned"].includes(
        currentRow?.status
      )
    ) {
      const relayResponse = await env.GUARDIAN_ARENA_RELAYER.fetch(
        "https://guardian.internal/relay",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.GUARDIAN_ARENA_RELAYER_SERVICE_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ operationId: submissionId, owner }),
        }
      )
      if (!relayResponse.ok) throw new Error("Arena relayer is unavailable")
      relayed = await relayResponse.json()
    } else {
      relayed = {
        status: currentRow.status,
        transactionHash: currentRow.tx_hash,
        nonce: currentRow.relayer_nonce,
      }
    }
    await store.updatePayment({
      submissionId,
      owner,
      status: relayed.status,
      transactionHash: relayed.transactionHash,
      relayerNonce: relayed.nonce,
      now,
    })
    return {
      status: relayed.status,
      transactionHash: relayed.transactionHash || null,
      requestHash: requestHash || current.request_hash,
    }
  } catch {
    const current = await store.paymentBySubmission(submissionId)
    const status =
      current?.signed_raw_tx || current?.signature
        ? current.signed_raw_tx
          ? "submission-unknown"
          : "signed"
        : "signing-requested"
    await store.updatePayment({ submissionId, owner, status, now })
    return {
      status,
      transactionHash: current?.tx_hash || null,
      requestHash: requestHash || current.request_hash,
    }
  }
}

export function createArenaPublicClient(env) {
  arenaPaymentContext(env)
  return createPublicClient({
    transport: http(env.GUARDIAN_ARENA_RPC_URL, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout: 15_000,
      retryCount: 1,
    }),
  })
}
