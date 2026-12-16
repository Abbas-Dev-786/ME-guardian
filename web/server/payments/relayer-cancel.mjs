import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  keccak256,
  parseTransaction,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { settleTenantGas } from "./tenant-gas.mjs"

// Cancels a relayed payment whose transaction is stuck (D4). Once the signed
// intent's deadline has passed by `graceSeconds`, the vault would deny it
// anyway (INTENT_EXPIRED), so the shared relayer spends the same nonce on a
// 0-value transfer to itself with a higher fee. Whichever transaction is mined
// frees the nonce for every tenant:
//
// - the cancellation: the operation ends as `cancelled` (final; no payment ran);
// - the original: it is reconciled as usual, normally as an INTENT_EXPIRED denial.
//
// Only operations this relayer signed are touched, and only through guarded
// updates, so a concurrent run cannot cancel twice.

export const CANCEL_GRACE_SECONDS = 120n
const CANCEL_GAS = 21000n

function transport(url) {
  return http(url, {
    fetchOptions: {
      headers: {
        accept: "application/json",
        "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
      },
    },
    timeout: 15000,
    retryCount: 1,
  })
}

const chainFor = (id, url) => ({
  id,
  name: "Guardian configured EVM",
  nativeCurrency: { name: "Native asset", symbol: "NATIVE", decimals: 18 },
  rpcUrls: { default: { http: [url] } },
})

// Fee for the cancellation: at least 12.5% above the original (most nodes
// require 10% to replace), and at least the current estimate.
export function cancellationFees(original, estimate) {
  const bump = (value) => (value * 1125n) / 1000n + 1n
  if (original.type === "eip1559" || original.maxFeePerGas !== undefined) {
    const maxPriorityFeePerGas = [
      bump(original.maxPriorityFeePerGas ?? 0n),
      estimate.maxPriorityFeePerGas ?? 0n,
    ].reduce((a, b) => (a > b ? a : b))
    const maxFeePerGas = [
      bump(original.maxFeePerGas),
      estimate.maxFeePerGas ?? estimate.gasPrice ?? 0n,
      maxPriorityFeePerGas,
    ].reduce((a, b) => (a > b ? a : b))
    return { type: "eip1559", maxFeePerGas, maxPriorityFeePerGas }
  }
  const gasPrice = [
    bump(original.gasPrice),
    estimate.gasPrice ?? estimate.maxFeePerGas ?? 0n,
  ].reduce((a, b) => (a > b ? a : b))
  return { type: "legacy", gasPrice }
}

function deadlineOf(row) {
  try {
    return BigInt(JSON.parse(row.intent_json).deadline)
  } catch {
    return null
  }
}

export async function cancelStuckRelays(
  env,
  {
    client,
    now = Date.now,
    graceSeconds = CANCEL_GRACE_SECONDS,
    limit = 5,
  } = {}
) {
  const key = env.GUARDIAN_RELAYER_PRIVATE_KEY?.trim()
  const chainId = Number(env.EXPECTED_EVM_CHAIN_ID)
  if (!key || !env.EVM_RPC_URL || !Number.isSafeInteger(chainId))
    throw new Error("Relayer cancellation is not configured")
  const account = privateKeyToAccount(key)
  const relayer = getAddress(account.address)
  client ||= createPublicClient({ transport: transport(env.EVM_RPC_URL) })
  if ((await client.getChainId()) !== chainId)
    throw new Error("Worker RPC chain mismatch")
  const db = env.GUARDIAN_IDENTITY_DB
  const latest = await client.getBlock({ blockTag: "latest" })
  const minedNonce = BigInt(
    await client.getTransactionCount({ address: relayer, blockTag: "latest" })
  )
  const summary = { cancelled: [], settled: [], skipped: [] }

  // 1. Settle earlier cancellations whose nonce is now mined.
  const { results: cancelling } = await db
    .prepare(
      "SELECT * FROM payment_operations WHERE relayer_address=? AND status='cancelling' LIMIT ?"
    )
    .bind(relayer.toLowerCase(), limit)
    .all()
  for (const row of cancelling) {
    if (BigInt(row.relayer_nonce) >= minedNonce) {
      // Not mined yet: make sure the cancellation is in the pool.
      if (row.cancel_raw_tx)
        await createWalletClient({
          account,
          chain: chainFor(chainId, env.EVM_RPC_URL),
          transport: transport(env.EVM_RPC_URL),
        })
          .sendRawTransaction({ serializedTransaction: row.cancel_raw_tx })
          .catch(() => {})
      continue
    }
    // The nonce is used. Decide which transaction used it only from a receipt:
    // a missing receipt (a lagging RPC node) leaves the row as it is.
    const receipt = await client
      .getTransactionReceipt({ hash: row.replacement_hash })
      .catch(() => null)
    const original = receipt
      ? null
      : await client
          .getTransactionReceipt({ hash: row.tx_hash })
          .catch(() => null)
    if (!receipt && !original) continue
    const cancelMined = Boolean(receipt)
    await db
      .prepare(
        "UPDATE payment_operations SET status=?,status_detail=?,updated_at=? WHERE operation_id=? AND owner_address=? AND status='cancelling'"
      )
      .bind(
        cancelMined ? "cancelled" : "submitted",
        cancelMined
          ? "Guardian cancelled this payment after its deadline passed. It did not run, and no funds moved."
          : "The original transaction was mined before the cancellation; its result is being read.",
        now(),
        row.operation_id,
        row.owner_address
      )
      .run()
    if (cancelMined && row.gas_reserved_wei && !row.gas_spent_wei)
      await settleTenantGas(db, {
        chainId,
        operationId: row.operation_id,
        owner: row.owner_address,
        spentWei: receipt.gasUsed * receipt.effectiveGasPrice,
      }).catch(() => {})
    summary.settled.push({
      operationId: row.operation_id,
      status: cancelMined ? "cancelled" : "submitted",
    })
  }

  // 2. Cancel relayed payments that are past their deadline and still unmined.
  const { results: stuck } = await db
    .prepare(
      "SELECT * FROM payment_operations WHERE relayer_address=? AND signed_raw_tx IS NOT NULL AND relayer_nonce IS NOT NULL " +
        "AND status IN ('submitted','submission-unknown','dropped') ORDER BY CAST(relayer_nonce AS INTEGER) LIMIT ?"
    )
    .bind(relayer.toLowerCase(), limit)
    .all()
  for (const row of stuck) {
    const deadline = deadlineOf(row)
    const nonce = BigInt(row.relayer_nonce)
    if (deadline === null || nonce < minedNonce) {
      summary.skipped.push({
        operationId: row.operation_id,
        reason: "mined-or-unknown",
      })
      continue
    }
    if (BigInt(latest.timestamp) < deadline + graceSeconds) {
      summary.skipped.push({
        operationId: row.operation_id,
        reason: "not-yet-due",
      })
      continue
    }
    const original = parseTransaction(row.signed_raw_tx)
    const estimate = await client
      .estimateFeesPerGas()
      .catch(async () => ({ gasPrice: await client.getGasPrice() }))
    const fees = cancellationFees(original, estimate)
    const fee = fees.maxFeePerGas ?? fees.gasPrice
    const ceiling = env.GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI
    if (ceiling && /^\d+$/.test(ceiling) && fee > BigInt(ceiling)) {
      summary.skipped.push({
        operationId: row.operation_id,
        reason: "fee-ceiling",
      })
      continue
    }
    const serialized = await account.signTransaction({
      chainId,
      to: relayer,
      value: 0n,
      data: "0x",
      gas: CANCEL_GAS,
      nonce: Number(nonce),
      ...fees,
    })
    const hash = keccak256(serialized).toLowerCase()
    // Record the cancellation before broadcasting it.
    const [marked] = await db.batch([
      db
        .prepare(
          "UPDATE payment_operations SET status='cancelling',replacement_hash=?,cancel_raw_tx=?,status_detail=?,updated_at=? " +
            "WHERE operation_id=? AND owner_address=? AND relayer_nonce=? AND status IN ('submitted','submission-unknown','dropped')"
        )
        .bind(
          hash,
          serialized,
          "The payment deadline passed before its transaction was mined. Guardian is cancelling it.",
          now(),
          row.operation_id,
          row.owner_address,
          row.relayer_nonce
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO payment_operation_transactions
          (operation_id,owner_address,tx_hash,relayer_address,relayer_nonce,to_address,input_digest,transaction_kind,replacement_of,first_seen_at)
          SELECT ?,?,?,?,?,?,?,'cancellation',?,? WHERE EXISTS
            (SELECT 1 FROM payment_operations WHERE operation_id=? AND owner_address=? AND status='cancelling' AND replacement_hash=?)`
        )
        .bind(
          row.operation_id,
          row.owner_address,
          hash,
          relayer.toLowerCase(),
          row.relayer_nonce,
          relayer.toLowerCase(),
          row.request_hash.toLowerCase(),
          row.tx_hash?.toLowerCase() || null,
          now(),
          row.operation_id,
          row.owner_address,
          hash
        ),
    ])
    if (marked.meta.changes !== 1) continue
    try {
      const wallet = createWalletClient({
        account,
        chain: chainFor(chainId, env.EVM_RPC_URL),
        transport: transport(env.EVM_RPC_URL),
      })
      await wallet.sendRawTransaction({ serializedTransaction: serialized })
    } catch {
      // Recorded; the next run sees the nonce state and settles it either way.
    }
    summary.cancelled.push({
      operationId: row.operation_id,
      cancellation: hash,
    })
  }
  return summary
}
