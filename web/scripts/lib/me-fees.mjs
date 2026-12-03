import { execFile } from "node:child_process"
import { promisify } from "node:util"

// Hub bank metadata defines 8 decimals for MEC. EVM balances have 18.
const umecInWei = 10n ** 10n
const feeCollector = "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2"
const hubRpc = "https://beta-hub-26657.explorer-testnet.me/"

export function relayFunding(gasPrice, meHub) {
  if (!meHub) return gasPrice * 650000n
  const perRequest = gasPrice * 325000n
  return 2n * ((perRequest + umecInWei - 1n) / umecInWei) * umecInWei
}

export function feeAtReceipt(block, results, receipt, payer) {
  const height = String(receipt.blockNumber)
  if (
    "0x" + block.block_id.hash.toLowerCase() !== receipt.blockHash ||
    block.block.header.height !== height ||
    results.height !== height ||
    results.txs_results.length !== block.block.data.txs.length
  )
    throw new Error("Hub fee evidence does not match the canonical EVM block")
  const attr = (event, key) =>
    event.attributes.find((a) => a.key === key)?.value
  const txs = results.txs_results.filter((tx) =>
    tx.events?.some(
      (e) =>
        e.type === "ethereum_tx" &&
        attr(e, "ethereumTxHash")?.toLowerCase() ===
          receipt.transactionHash.toLowerCase()
    )
  )
  if (txs.length !== 1 || Number(txs[0].code) !== 0)
    throw new Error("Expected one successful Hub transaction for this receipt")
  const events = txs[0].events
  const fees = events.filter(
    (e) => e.type === "tx" && attr(e, "fee") !== undefined
  )
  const bankAmount = (amount) => {
    if (!/^\d+umec$/.test(amount))
      throw new Error("Unexpected Hub fee denomination")
    return BigInt(amount.slice(0, -4))
  }
  if (fees.length !== 1) throw new Error("Hub fee charge is ambiguous")
  const charged = bankAmount(attr(fees[0], "fee"))
  let debited = 0n,
    refunded = 0n
  for (const e of events.filter((e) => e.type === "transfer")) {
    const sender = attr(e, "sender"),
      recipient = attr(e, "recipient")
    if (sender === payer && recipient === feeCollector)
      debited += bankAmount(attr(e, "amount"))
    if (sender === feeCollector && recipient === payer)
      refunded += bankAmount(attr(e, "amount"))
  }
  if (debited !== charged || refunded > charged)
    throw new Error("Hub fee transfers do not match the fee payer")
  return {
    fee: (charged - refunded) * umecInWei,
    chargedUmec: charged,
    refundedUmec: refunded,
    umecInWei,
    hubTransactions: results.txs_results.length,
    blockHash: receipt.blockHash,
    source: hubRpc,
  }
}

export async function readHubFee(receipt) {
  const fetchResult = async (method) => {
    const res = await fetch(
      hubRpc + method + "?height=" + receipt.blockNumber,
      { signal: AbortSignal.timeout(15000) }
    )
    if (!res.ok) throw new Error("Hub block fee data unavailable")
    const json = await res.json()
    if (!json.result) throw new Error("Missing Hub block fee result")
    return json.result
  }
  const [block, results, payer] = await Promise.all([
    fetchResult("block"),
    fetchResult("block_results"),
    promisify(execFile)(
      process.execPath,
      ["web/scripts/convert-me-address.mjs", receipt.from],
      { timeout: 10000, windowsHide: true }
    ),
  ])
  return feeAtReceipt(block, results, receipt, payer.stdout.trim())
}
