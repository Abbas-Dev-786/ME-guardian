import {
  decodeEventLog,
  decodeFunctionData,
  getAddress,
  zeroAddress,
} from "viem"
import { reasonName } from "../../shared/reason-codes.mjs"
import { paymentIntentDigest } from "../../shared/typed-data.mjs"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }

const transferAbi = [
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
]

function notFound(error, name) {
  return (
    error?.name === name ||
    error?.name === "TransactionNotFoundError" ||
    error?.name === "TransactionReceiptNotFoundError"
  )
}

function decodeMatchingLogs(receipt, vault, requestHash) {
  const matched = []
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== vault.toLowerCase()) continue
    try {
      const parsed = decodeEventLog({
        abi: vaultAbi,
        data: log.data,
        topics: log.topics,
      })
      if (
        parsed.args.requestHash?.toLowerCase() === requestHash.toLowerCase()
      ) {
        matched.push({
          name: parsed.eventName,
          args: parsed.args,
          logIndex: log.logIndex,
        })
      }
    } catch {}
  }
  return matched
}

async function nativeTrace(client, transactionHash, vault, recipient, amount) {
  try {
    const result = await client.request({
      method: "debug_traceTransaction",
      params: [transactionHash, { tracer: "callTracer" }],
    })
    const matches = []
    const visit = (call) => {
      if (
        call?.from?.toLowerCase() === vault.toLowerCase() &&
        call?.to?.toLowerCase() === recipient.toLowerCase() &&
        typeof call.value === "string" &&
        BigInt(call.value) === amount
      )
        matches.push(call)
      for (const child of call?.calls || []) visit(child)
    }
    visit(result)
    return matches.length === 1
  } catch {
    return false
  }
}

async function readCurrentAuthorization(
  client,
  deployment,
  intent,
  blockNumber
) {
  const [vaultOwner, frozen, policyVersion, payee, mandate, block] =
    await Promise.all([
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
        blockNumber,
      }),
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "frozen",
        blockNumber,
      }),
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "policyVersion",
        blockNumber,
      }),
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [intent.payeeId],
        blockNumber,
      }),
      client.readContract({
        address: deployment.passportRegistry,
        abi: passportAbi,
        functionName: "getMandate",
        args: [intent.agentId],
        blockNumber,
      }),
      client.getBlock({ blockNumber }),
    ])
  const quarantined = await client.readContract({
    address: deployment.identityRegistry,
    abi: identityAbi,
    functionName: "isEpochQuarantined",
    args: [mandate.issuerId, mandate.epoch],
    blockNumber,
  })
  const canonical = await client.getBlock({ blockNumber })
  if (!block.hash || canonical.hash !== block.hash)
    throw new Error("Current state was reorganized")
  const authorization = mandate.revoked
    ? "Revoked"
    : frozen
      ? "Frozen"
      : quarantined
        ? "Quarantined"
        : BigInt(block.timestamp) >= BigInt(mandate.expiresAt)
          ? "Expired"
          : "Active"
  return {
    owner: getAddress(vaultOwner),
    authorization,
    frozen,
    policyVersion: policyVersion.toString(),
    payee: {
      payoutAddress: getAddress(payee[0]),
      version: payee[1].toString(),
      active: payee[2],
    },
    source: {
      blockNumber: blockNumber.toString(),
      blockHash: block.hash,
      timestamp: block.timestamp.toString(),
    },
  }
}

export async function readPaymentReceipt(
  client,
  deployment,
  transactionHash,
  confirmationsRequired
) {
  try {
    if ((await client.getChainId()) !== deployment.chainId)
      return {
        status: "unavailable",
        error: "Configured chain is unavailable.",
      }
    let transaction
    let receipt
    try {
      transaction = await client.getTransaction({ hash: transactionHash })
    } catch (error) {
      return notFound(error, "TransactionNotFoundError")
        ? { status: "pending", transactionHash }
        : {
            status: "unavailable",
            error: "The configured RPC could not establish transaction status.",
          }
    }
    try {
      receipt = await client.getTransactionReceipt({ hash: transactionHash })
    } catch (error) {
      return notFound(error, "TransactionReceiptNotFoundError")
        ? {
            status: "pending",
            transactionHash,
            from: transaction.from,
            to: transaction.to,
          }
        : {
            status: "unavailable",
            error: "The configured RPC could not establish receipt status.",
          }
    }
    const [canonicalBlock, latestBlock] = await Promise.all([
      client.getBlock({ blockNumber: receipt.blockNumber }),
      // The current head, never viem's cached value: a cached head can be
      // older than the receipt's block and undercount confirmations.
      client.getBlockNumber({ cacheTime: 0 }),
    ])
    if (canonicalBlock.hash !== receipt.blockHash)
      return {
        status: "orphaned",
        transactionHash,
        blockNumber: receipt.blockNumber.toString(),
      }
    const confirmations = latestBlock - receipt.blockNumber + 1n
    if (confirmations < BigInt(confirmationsRequired))
      return {
        status: "confirming",
        transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        confirmations: confirmations.toString(),
        requiredConfirmations: confirmationsRequired,
      }
    if (transaction.to?.toLowerCase() !== deployment.vault.toLowerCase())
      return {
        status: "invalid",
        error: "Transaction did not target the configured vault.",
      }
    let call
    try {
      call = decodeFunctionData({ abi: vaultAbi, data: transaction.input })
    } catch {
      return {
        status: "invalid",
        error: "Transaction input is not a recognized vault call.",
      }
    }
    if (!["requestPayment", "finalizeHeld"].includes(call.functionName))
      return {
        status: "invalid",
        error: "Transaction is not a payment request.",
      }
    if (receipt.status === "reverted")
      return {
        status: "reverted",
        transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
        confirmations: confirmations.toString(),
      }
    // A finalized hold is verified from the intent the vault stored for it, and
    // only if that intent hashes to the request hash the transaction names. The
    // vault never deletes a held intent, so the current state is read: it needs
    // no historical (archive) state, however old the finalization is.
    let intent = call.args[0]
    if (call.functionName === "finalizeHeld") {
      const held = await client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "getHeldPayment",
        args: [call.args[0]],
      })
      intent = held[0]
      if (
        paymentIntentDigest(
          deployment.chainId,
          deployment.vault,
          intent
        ).toLowerCase() !== String(call.args[0]).toLowerCase()
      )
        return {
          status: "invalid",
          error: "Held payment does not match the finalized request.",
        }
    }
    const requestHash = paymentIntentDigest(
      deployment.chainId,
      deployment.vault,
      intent
    )
    const events = decodeMatchingLogs(receipt, deployment.vault, requestHash)
    const decisions = events.filter((event) =>
      ["PaymentExecuted", "PaymentDenied", "PaymentHeld"].includes(event.name)
    )
    const contexts = events.filter(
      (event) => event.name === "PaymentDecisionContext"
    )
    if (decisions.length !== 1 || contexts.length !== 1)
      return {
        status: "missing-context",
        transactionHash,
        requestHash,
        blockNumber: receipt.blockNumber.toString(),
      }
    const decision = decisions[0]
    const context = contexts[0]
    if (
      context.args.payeeId.toLowerCase() !== intent.payeeId.toLowerCase() ||
      (decision.name === "PaymentDenied" &&
        BigInt(decision.args.agentId) !== BigInt(intent.agentId)) ||
      (decision.name === "PaymentHeld" &&
        (BigInt(decision.args.agentId) !== BigInt(intent.agentId) ||
          BigInt(context.args.policyVersion) !== BigInt(intent.policyVersion) ||
          BigInt(decision.args.amount) !== BigInt(intent.amount) ||
          BigInt(decision.args.deadline) !== BigInt(intent.deadline))) ||
      (decision.name === "PaymentExecuted" &&
        (BigInt(context.args.payeeVersion) !== BigInt(intent.payeeVersion) ||
          BigInt(context.args.policyVersion) !== BigInt(intent.policyVersion) ||
          decision.args.payeeId.toLowerCase() !==
            intent.payeeId.toLowerCase() ||
          decision.args.payout.toLowerCase() !==
            intent.proposedRecipient.toLowerCase() ||
          BigInt(decision.args.amount) !== BigInt(intent.amount) ||
          context.args.payeeActive !== true))
    )
      return { status: "ambiguous-context", transactionHash, requestHash }

    let current = null
    try {
      current = await readCurrentAuthorization(
        client,
        deployment,
        intent,
        latestBlock
      )
    } catch {
      // Historical receipt evidence can still be valid when current-state reads fail.
    }
    let movement = { source: "unverified", verified: false }
    if (decision.name === "PaymentDenied") {
      movement = { source: "confirmed-denial-no-transfer", verified: true }
    } else if (decision.name === "PaymentHeld") {
      movement = { source: "confirmed-held-no-transfer", verified: true }
    } else if (intent.asset.toLowerCase() === zeroAddress.toLowerCase()) {
      const verified = await nativeTrace(
        client,
        transactionHash,
        deployment.vault,
        decision.args.payout,
        BigInt(decision.args.amount)
      )
      movement = {
        source: verified
          ? "native-transaction-trace"
          : "unverified-native-block-movement",
        verified,
      }
    } else {
      const logs = receipt.logs.filter((log) => {
        if (log.address.toLowerCase() !== intent.asset.toLowerCase())
          return false
        try {
          const parsed = decodeEventLog({
            abi: transferAbi,
            data: log.data,
            topics: log.topics,
          })
          return (
            parsed.args.from.toLowerCase() === deployment.vault.toLowerCase() &&
            parsed.args.to.toLowerCase() ===
              decision.args.payout.toLowerCase() &&
            BigInt(parsed.args.value) === BigInt(decision.args.amount)
          )
        } catch {
          return false
        }
      })
      movement = {
        source:
          logs.length === 1
            ? "token-transfer-log"
            : "unverified-token-movement",
        verified: logs.length === 1,
      }
    }
    const finalCanonicalBlock = await client.getBlock({
      blockNumber: receipt.blockNumber,
    })
    if (finalCanonicalBlock.hash !== receipt.blockHash)
      return {
        status: "orphaned",
        transactionHash,
        blockNumber: receipt.blockNumber.toString(),
      }
    return {
      status:
        decision.name === "PaymentHeld"
          ? "held"
          : decision.name === "PaymentExecuted"
            ? "confirmed-executed"
            : "confirmed-denied",
      decision: decision.name,
      reasonCode:
        decision.args.reasonCode === undefined
          ? null
          : Number(decision.args.reasonCode),
      reasonName:
        decision.args.reasonCode === undefined
          ? null
          : reasonName(decision.args.reasonCode),
      requestHash,
      intent: {
        agentId: intent.agentId.toString(),
        agentSigner: getAddress(intent.agentSigner),
        asset: getAddress(intent.asset),
        payeeId: intent.payeeId,
        payeeVersion: intent.payeeVersion.toString(),
        proposedRecipient: getAddress(intent.proposedRecipient),
        amount: intent.amount.toString(),
        nonce: intent.nonce.toString(),
        deadline: intent.deadline.toString(),
        policyVersion: intent.policyVersion.toString(),
        purposeHash: intent.purposeHash,
      },
      decisionContext: {
        payeeId: context.args.payeeId,
        recordedPayout: getAddress(context.args.recordedPayout),
        payeeVersion: context.args.payeeVersion.toString(),
        payeeActive: context.args.payeeActive,
        policyVersion: context.args.policyVersion.toString(),
      },
      current,
      currentUnavailable: current === null,
      movement,
      transaction: {
        hash: transactionHash,
        from: getAddress(transaction.from),
        to: getAddress(transaction.to),
        status: receipt.status,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
        transactionIndex: receipt.transactionIndex,
        decisionLogIndex: decision.logIndex,
        contextLogIndex: context.logIndex,
        confirmations: confirmations.toString(),
        requiredConfirmations: confirmationsRequired,
      },
      observedAt: new Date().toISOString(),
    }
  } catch {
    return {
      status: "unavailable",
      error: "Payment evidence is currently unavailable.",
    }
  }
}
