import { readPaymentReceipt } from "../verification/payment-receipt.mjs"

export async function reconcileArenaReceipt({
  client,
  deployment,
  store,
  transactionHash,
  owner,
  now = Date.now(),
}) {
  const result = await readPaymentReceipt(
    client,
    deployment,
    transactionHash,
    deployment.confirmations || 1
  )
  if (["confirmed-executed", "confirmed-denied"].includes(result.status)) {
    const tx = result.transaction
    const receipt = await client.getTransactionReceipt({
      hash: transactionHash,
    })
    const actualGasWei = (
      BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice || 0n)
    ).toString()
    const actualBaseUnits =
      result.status === "confirmed-executed" ? result.intent.amount : "0"
    await store.recordReceipt(
      {
        chainId: deployment.chainId,
        vault: deployment.vault,
        requestHash: result.requestHash,
        transactionHash,
        transactionIndex: Number(tx.transactionIndex),
        decisionLogIndex: Number(tx.decisionLogIndex),
        blockNumber: Number(tx.blockNumber),
        blockHash: tx.blockHash,
        receiptStatus: tx.status === "success" ? 1 : 0,
        decision: result.decision,
        reasonCode: result.reasonCode,
      },
      { actualBaseUnits, actualGasWei, now }
    )
  } else if (result.status === "reverted") {
    const receipt = await client.getTransactionReceipt({
      hash: transactionHash,
    })
    const row = await store.submissionByTransaction(transactionHash)
    if (row)
      await store.settleReverted({
        submissionId: row.submission_id,
        owner,
        actualGasWei: (
          BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice || 0n)
        ).toString(),
        now,
      })
  } else if (result.status === "orphaned") {
    // A canonical block mismatch is detected before the transaction calldata is
    // decoded, so readPaymentReceipt cannot always derive the signed request
    // hash. Recover it from the persisted transaction row to retract an earlier
    // canonical metric when that transaction was reorganized out.
    const row = await store.submissionByTransaction(transactionHash)
    const requestHash = result.requestHash || row?.request_hash
    if (requestHash)
      await store.markReceiptNonCanonical({
        chainId: deployment.chainId,
        vault: deployment.vault,
        requestHash,
        now,
      })
  } else {
    const row = await store.submissionByTransaction(transactionHash)
    if (row && result.status !== "unavailable" && result.status !== "invalid")
      await store.updatePayment({
        submissionId: row.submission_id,
        owner,
        status: result.status,
        now,
      })
  }
  return result
}

export async function reconcileArenaPending({
  client,
  deployment,
  store,
  owner,
  limit = 100,
  now = Date.now(),
}) {
  const rows = await store.pendingReceipts(limit)
  const results = []
  for (const row of rows) {
    if (
      Number(row.chain_id) !== deployment.chainId ||
      row.vault_address.toLowerCase() !== deployment.vault.toLowerCase()
    )
      continue
    results.push(
      await reconcileArenaReceipt({
        client,
        deployment,
        store,
        transactionHash: row.transaction_hash,
        owner,
        now,
      })
    )
  }
  return results
}
