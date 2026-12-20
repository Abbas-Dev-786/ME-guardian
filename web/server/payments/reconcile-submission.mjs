import { decodeFunctionData, getAddress } from "viem"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { paymentIntentDigest } from "../../shared/typed-data.mjs"

function requestIntent(candidate, vault) {
  try {
    if (!candidate.to || candidate.to.toLowerCase() !== vault.toLowerCase())
      return null
    const decoded = decodeFunctionData({ abi: vaultAbi, data: candidate.input })
    return decoded.functionName === "requestPayment" ? decoded.args[0] : null
  } catch {
    return null
  }
}

function isSameRequest(candidate, row, chainId, vault) {
  const intent = requestIntent(candidate, vault)
  return Boolean(
    intent &&
    paymentIntentDigest(chainId, vault, intent).toLowerCase() ===
      row.request_hash.toLowerCase()
  )
}

function isCancellation(candidate, relayerAddress) {
  try {
    const input = candidate.input || candidate.data || "0x"
    return (
      candidate.to?.toLowerCase() === relayerAddress.toLowerCase() &&
      input === "0x" &&
      BigInt(candidate.value ?? 0n) === 0n
    )
  } catch {
    return false
  }
}

async function findMinedNonce(client, row, latest) {
  if (
    !row.relayer_address ||
    row.relayer_nonce === null ||
    row.relayer_nonce === undefined
  )
    return null
  const maxWindow = Math.max(
    1,
    Math.min(Number(process.env.GUARDIAN_RECONCILE_BLOCK_WINDOW || 256), 2048)
  )
  const recentStart =
    latest > BigInt(maxWindow) ? latest - BigInt(maxWindow) : 0n
  const storedStart =
    row.reconcile_cursor_block === null ||
    row.reconcile_cursor_block === undefined
      ? BigInt(row.broadcast_after_block ?? row.prepared_block ?? 0)
      : BigInt(row.reconcile_cursor_block) > 12n
        ? BigInt(row.reconcile_cursor_block) - 12n
        : 0n
  const from = storedStart > recentStart ? storedStart : recentStart
  if (from > latest) return null
  const nonce = BigInt(row.relayer_nonce)
  for (let number = from; number <= latest; number++) {
    const block = await client.getBlock({
      blockNumber: number,
      includeTransactions: true,
    })
    const matches = (block.transactions || []).filter(
      (tx) =>
        typeof tx === "object" &&
        tx.from?.toLowerCase() === row.relayer_address.toLowerCase() &&
        BigInt(tx.nonce) === nonce
    )
    if (matches.length > 1)
      return { ambiguous: true, blockNumber: number, blockHash: block.hash }
    if (matches.length === 1) {
      const canonical = await client.getBlock({ blockNumber: number })
      if (canonical.hash !== block.hash) return { reorg: true }
      return {
        transaction: matches[0],
        blockNumber: number,
        blockHash: block.hash,
      }
    }
  }
  return { scannedThrough: latest }
}

async function inspectPool(client, address, nonce) {
  try {
    const result = await client.request({
      method: "txpool_content",
      params: [],
    })
    if (
      !result ||
      typeof result !== "object" ||
      !result.pending ||
      !result.queued
    )
      return { supported: false }
    for (const bucket of [result.pending, result.queued]) {
      const accountEntry = Object.entries(bucket).find(
        ([key]) => key.toLowerCase() === address.toLowerCase()
      )?.[1]
      if (!accountEntry) continue
      for (const [nonceKey, transaction] of Object.entries(accountEntry)) {
        try {
          if (BigInt(nonceKey) === BigInt(nonce))
            return { supported: true, transaction }
        } catch {}
      }
    }
    return { supported: true, transaction: null }
  } catch {
    return { supported: false }
  }
}

async function rememberTransaction(
  db,
  row,
  transaction,
  kind,
  replacementOf,
  blockNumber = null,
  blockHash = null
) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO payment_operation_transactions
    (operation_id,owner_address,tx_hash,relayer_address,relayer_nonce,to_address,input_digest,transaction_kind,replacement_of,block_number,block_hash,first_seen_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      row.operation_id,
      row.owner_address,
      transaction.hash.toLowerCase(),
      row.relayer_address.toLowerCase(),
      String(transaction.nonce),
      transaction.to?.toLowerCase() ||
        "0x0000000000000000000000000000000000000000",
      row.request_hash.toLowerCase(),
      kind,
      replacementOf?.toLowerCase() || null,
      blockNumber === null ? null : Number(blockNumber),
      blockHash,
      Date.now()
    )
}

async function updateReplacement(
  db,
  row,
  transaction,
  deployment,
  chainId,
  blockNumber,
  blockHash
) {
  const same = isSameRequest(transaction, row, chainId, deployment.vault)
  const cancellation = isCancellation(transaction, row.relayer_address)
  const modifiedPayment = Boolean(
    !same && !cancellation && requestIntent(transaction, deployment.vault)
  )
  const transactionKind = same
    ? "same-request-replacement"
    : cancellation
      ? "cancellation"
      : modifiedPayment
        ? "modified-request-replacement"
        : "different-request-replacement"
  const original = row.tx_hash
  await rememberTransaction(
    db,
    row,
    transaction,
    transactionKind,
    original,
    blockNumber,
    blockHash
  )
  await db
    .prepare(
      `UPDATE payment_operations SET replacement_hash=?,tx_hash=?,status=?,status_detail=?,updated_at=? WHERE operation_id=? AND owner_address=?`
    )
    .run(
      transaction.hash.toLowerCase(),
      same ? transaction.hash.toLowerCase() : original,
      same ? "submitted" : "replaced",
      same
        ? "A fee replacement with the same signed payment request was found."
        : cancellation
          ? "A cancellation transaction used this relayer nonce; this payment request was not submitted under that nonce."
          : modifiedPayment
            ? "A modified payment request used this relayer nonce; this signed payment request was not submitted under that nonce."
            : "A different transaction used this relayer nonce; this payment request was not submitted under that nonce.",
      Date.now(),
      row.operation_id,
      row.owner_address
    )
  return same ? "submitted" : "replaced"
}

export async function recoverByRequestHash({ db, row, client, deployment }) {
  if (row.tx_hash || !row.request_hash || row.prepared_block === null)
    return row
  const latest = await client.getBlockNumber({ cacheTime: 0 })
  let from = BigInt(row.request_scan_cursor ?? row.prepared_block)
  if (latest < from) return row
  let transactions = []
  // Bound each status read while retaining progress for older operations.
  for (let chunk = 0; chunk < 4 && from <= latest; chunk++) {
    const to = from + 9999n < latest ? from + 9999n : latest
    const [executed, denied, held] = await Promise.all([
      client.getLogs({
        address: deployment.vault,
        event: {
          type: "event",
          name: "PaymentExecuted",
          inputs: [
            { name: "requestHash", type: "bytes32", indexed: true },
            { name: "payeeId", type: "bytes32", indexed: true },
            { name: "payout", type: "address", indexed: false },
            { name: "amount", type: "uint256", indexed: false },
          ],
        },
        args: { requestHash: row.request_hash },
        fromBlock: from,
        toBlock: to,
      }),
      client.getLogs({
        address: deployment.vault,
        event: {
          type: "event",
          name: "PaymentDenied",
          inputs: [
            { name: "requestHash", type: "bytes32", indexed: true },
            { name: "agentId", type: "uint256", indexed: true },
            { name: "reasonCode", type: "uint16", indexed: false },
          ],
        },
        args: { requestHash: row.request_hash },
        fromBlock: from,
        toBlock: to,
      }),
      client.getLogs({
        address: deployment.vault,
        event: {
          type: "event",
          name: "PaymentHeld",
          inputs: [
            { name: "requestHash", type: "bytes32", indexed: true },
            { name: "agentId", type: "uint256", indexed: true },
            { name: "amount", type: "uint256", indexed: false },
            { name: "deadline", type: "uint256", indexed: false },
          ],
        },
        args: { requestHash: row.request_hash },
        fromBlock: from,
        toBlock: to,
      }),
    ])
    // A finalized hold also emits PaymentExecuted for the same request. Recover
    // the original hold and let heldOutcome locate and verify its settlement.
    const decisions = held.length ? held : [...executed, ...denied]
    transactions = [
      ...new Map(
        decisions.map((log) => [log.transactionHash.toLowerCase(), log])
      ).values(),
    ]
    if (transactions.length) break
    // Revisit recent blocks to accommodate a shallow reorganization.
    const prepared = BigInt(row.prepared_block)
    const next = to >= prepared + 11n ? to - 11n : prepared
    await db
      .prepare(
        "UPDATE payment_operations SET request_scan_cursor=? WHERE operation_id=? AND owner_address=? AND tx_hash IS NULL AND (request_scan_cursor IS NULL OR request_scan_cursor < ?)"
      )
      .run(Number(next), row.operation_id, row.owner_address, Number(next))
    from = to + 1n
  }
  if (transactions.length > 1) {
    await db
      .prepare(
        "UPDATE payment_operations SET status='ambiguous',status_detail='Multiple on-chain decisions reference this signed request hash.',updated_at=? WHERE operation_id=? AND owner_address=?"
      )
      .run(Date.now(), row.operation_id, row.owner_address)
    row = await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(row.operation_id, row.owner_address)
  } else if (transactions.length === 1) {
    const txHash = transactions[0].transactionHash.toLowerCase()
    await db
      .prepare(
        "UPDATE payment_operations SET tx_hash=?,status='submitted',status_detail=NULL,updated_at=? WHERE operation_id=? AND owner_address=?"
      )
      .run(txHash, Date.now(), row.operation_id, row.owner_address)
    row = await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(row.operation_id, row.owner_address)
  }
  return row
}

export async function reconcileRelayerNonce({
  db,
  row,
  client,
  deployment,
  chainId,
}) {
  if (
    ["replaced", "cancelling", "cancelled"].includes(row.status) ||
    row.relayer_nonce === null ||
    row.relayer_nonce === undefined ||
    !row.relayer_address
  )
    return row
  const latest = await client.getBlockNumber({ cacheTime: 0 })
  const mined = await findMinedNonce(client, row, latest)
  if (mined?.ambiguous) {
    await db
      .prepare(
        "UPDATE payment_operations SET status='ambiguous',status_detail='More than one transaction appeared with the relayer sender and nonce.',updated_at=? WHERE operation_id=? AND owner_address=?"
      )
      .run(Date.now(), row.operation_id, row.owner_address)
  } else if (mined?.transaction) {
    const tx = mined.transaction
    if (tx.hash.toLowerCase() !== row.tx_hash?.toLowerCase())
      await updateReplacement(
        db,
        row,
        tx,
        deployment,
        chainId,
        mined.blockNumber,
        mined.blockHash
      )
    else {
      await db
        .prepare(
          "UPDATE payment_operations SET status='submitted',status_detail=NULL,dropped_at=NULL,updated_at=? WHERE operation_id=? AND owner_address=? AND status IN ('submission-unknown','dropped','orphaned')"
        )
        .run(Date.now(), row.operation_id, row.owner_address)
      await db
        .prepare(
          "UPDATE payment_operation_transactions SET block_number=?,block_hash=? WHERE owner_address=? AND operation_id=? AND tx_hash=?"
        )
        .run(
          Number(mined.blockNumber),
          mined.blockHash,
          row.owner_address,
          row.operation_id,
          tx.hash.toLowerCase()
        )
    }
  } else if (mined?.scannedThrough !== undefined) {
    await db
      .prepare(
        "UPDATE payment_operations SET reconcile_cursor_block=?,updated_at=? WHERE operation_id=? AND owner_address=?"
      )
      .run(
        Number(mined.scannedThrough),
        Date.now(),
        row.operation_id,
        row.owner_address
      )
    const pool = await inspectPool(
      client,
      row.relayer_address,
      row.relayer_nonce
    )
    if (
      pool.transaction &&
      pool.transaction.hash?.toLowerCase() !== row.tx_hash?.toLowerCase()
    ) {
      await updateReplacement(
        db,
        row,
        pool.transaction,
        deployment,
        chainId,
        null,
        null
      )
    } else if (pool.transaction) {
      await db
        .prepare(
          "UPDATE payment_operations SET status='submitted',status_detail=NULL,dropped_at=NULL,updated_at=? WHERE operation_id=? AND owner_address=? AND status IN ('submission-unknown','dropped','orphaned')"
        )
        .run(Date.now(), row.operation_id, row.owner_address)
    } else if (!pool.transaction && pool.supported) {
      const pendingNonce = await client.getTransactionCount({
        address: getAddress(row.relayer_address),
        blockTag: "pending",
      })
      const ageMs =
        Date.now() - Number(row.submission_started_at || row.updated_at)
      if (
        BigInt(pendingNonce) <= BigInt(row.relayer_nonce) &&
        ageMs >= 120000
      ) {
        await db
          .prepare(
            "UPDATE payment_operations SET status='dropped',dropped_at=COALESCE(dropped_at,?),status_detail='The configured RPC transaction pool no longer contains this nonce and the nonce is not mined.',updated_at=? WHERE operation_id=? AND owner_address=?"
          )
          .run(Date.now(), Date.now(), row.operation_id, row.owner_address)
      }
    }
  }
  return db
    .prepare(
      "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
    )
    .get(row.operation_id, row.owner_address)
}
