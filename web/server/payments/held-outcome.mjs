import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { readPaymentReceipt } from "../verification/payment-receipt.mjs"

// How a hold ended, from the vault's HoldStatus. null while it is still open.
const OUTCOMES = {
  3: { status: "held-declined", decision: "HeldPaymentDeclined" },
  4: { status: "confirmed-executed", decision: "PaymentExecuted" },
  5: { status: "held-expired", decision: "HeldPaymentExpired" },
}
const EXECUTED = 4
const SCAN_CHUNK = 5000n
const SCAN_CHUNKS = 40

const heldPaymentUpdated = {
  type: "event",
  name: "HeldPaymentUpdated",
  inputs: [
    { name: "requestHash", type: "bytes32", indexed: true },
    { name: "status", type: "uint8", indexed: false },
  ],
}

// The finalizeHeld transaction for a request hash, searched forward from the
// block that held it. Bounded so a status read never scans without limit.
async function findSettlement(client, deployment, requestHash, fromBlock) {
  const latest = await client.getBlockNumber({ cacheTime: 0 })
  let from = BigInt(fromBlock)
  for (let chunk = 0; chunk < SCAN_CHUNKS && from <= latest; chunk++) {
    const to = from + SCAN_CHUNK - 1n < latest ? from + SCAN_CHUNK - 1n : latest
    const logs = await client.getLogs({
      address: deployment.vault,
      event: heldPaymentUpdated,
      args: { requestHash },
      fromBlock: from,
      toBlock: to,
    })
    const executed = logs.find((log) => Number(log.args.status) === EXECUTED)
    if (executed) return executed.transactionHash.toLowerCase()
    from = to + 1n
  }
  return null
}

// The current state of an operation whose request transaction ended in
// PaymentHeld. `heldBlock` is that transaction's block. A finalized hold is
// confirmed-executed only once its own transaction verifies, with the same
// evidence checks as any other payment; until then it stays "held".
export async function heldOutcome(
  client,
  deployment,
  { requestHash, heldBlock, settlementTxHash, confirmations }
) {
  // A previously verified settlement takes precedence over a stale vault-state
  // read while it still verifies. If the RPC cannot answer, or the
  // transaction is back in a block that is still confirming, keep the last
  // recorded result. Any other answer (reorganized out, no longer on the
  // chain, reverted, or a different request) means the recorded transaction
  // no longer proves payment, and the vault's own state decides below.
  let staleSettlement = false
  if (settlementTxHash) {
    const previous = await readPaymentReceipt(
      client,
      deployment,
      settlementTxHash,
      confirmations
    )
    if (
      previous.status === "confirmed-executed" &&
      previous.requestHash?.toLowerCase() === requestHash.toLowerCase()
    )
      return {
        ...OUTCOMES[EXECUTED],
        settlementTxHash,
        movementSource: previous.movement.source,
      }
    if (previous.status === "unavailable" || previous.status === "confirming")
      throw new Error("Settlement evidence is temporarily unavailable")
    staleSettlement = true
    settlementTxHash = null
  }
  const held = await client.readContract({
    address: deployment.vault,
    abi: vaultAbi,
    functionName: "getHeldPayment",
    args: [requestHash],
  })
  const statusCode = Number(held[1])
  const outcome = OUTCOMES[statusCode]
  if (!outcome) {
    // A pending or approved hold past its deadline can no longer be paid:
    // approveHeld and finalizeHeld both refuse once block.timestamp reaches
    // it. The vault still stores it as open until someone (anyone) calls
    // closeExpiredHold, so say so instead of reporting "held".
    const latest = await client.getBlock({ blockTag: "latest" })
    if (BigInt(latest.timestamp) >= BigInt(held[0].deadline))
      return {
        status: "held-expired-unclosed",
        decision: "PaymentHeld",
        clearSettlement: staleSettlement,
      }
    return {
      status: "held",
      decision: "PaymentHeld",
      clearSettlement: staleSettlement,
    }
  }
  if (statusCode !== EXECUTED)
    return { ...outcome, clearSettlement: staleSettlement }

  const settlement =
    settlementTxHash ||
    (await findSettlement(client, deployment, requestHash, heldBlock))
  if (!settlement)
    // The vault says it paid, but the paying transaction is outside the
    // search window. Report the on-chain fact without transfer evidence.
    return {
      ...outcome,
      movementSource: "held-finalized-unlocated",
      clearSettlement: staleSettlement,
    }
  const receipt = await readPaymentReceipt(
    client,
    deployment,
    settlement,
    confirmations
  )
  if (
    receipt.status !== "confirmed-executed" ||
    receipt.requestHash?.toLowerCase() !== requestHash.toLowerCase()
  )
    throw new Error("Settlement evidence is unavailable or no longer canonical")
  return {
    ...outcome,
    settlementTxHash: settlement,
    movementSource: receipt.movement.source,
  }
}
