import "server-only"
import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createPublicClient, http } from "viem"
import { readPaymentReceipt } from "./payment-receipt.mjs"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { deploymentFromEnvironment } from "./deployment.mjs"
import { runtimeEnv } from "../runtime-env.mjs"

function relayOutcome(row, transactionHash) {
  if (!row) return null
  if (["replaced", "dropped", "ambiguous"].includes(row.status))
    return {
      status: row.status,
      transactionHash,
      replacementHash: row.replacement_hash,
      requestHash: row.request_hash,
      statusDetail:
        "The relayer recorded this transaction as " + row.status + ".",
      source: "configured-relayer-reconciliation",
    }
  if (
    (row.replacement_hash || row.requested_transaction_kind === "original") &&
    row.tx_hash?.toLowerCase() !== transactionHash.toLowerCase()
  )
    return {
      status: "replaced",
      transactionHash,
      replacementHash: row.tx_hash,
      requestHash: row.request_hash,
      statusDetail:
        "This transaction hash was replaced by another transaction using the same relayer nonce.",
      source: "configured-relayer-reconciliation",
    }
  return null
}

async function persistedRelayOutcome(transactionHash) {
  try {
    const env = await runtimeEnv()
    const row = await env.GUARDIAN_IDENTITY_DB.prepare(
      `
      SELECT o.status,o.tx_hash,o.replacement_hash,o.request_hash,
        t.transaction_kind AS requested_transaction_kind
      FROM payment_operation_transactions t JOIN payment_operations o
        ON o.operation_id=t.operation_id AND o.owner_address=t.owner_address
      WHERE lower(t.tx_hash)=lower(?)
      UNION ALL
      SELECT status,tx_hash,replacement_hash,request_hash,NULL AS requested_transaction_kind
      FROM payment_operations WHERE lower(tx_hash)=lower(?) OR lower(replacement_hash)=lower(?)
      LIMIT 1
    `
    )
      .bind(transactionHash, transactionHash, transactionHash)
      .first()
    return relayOutcome(row, transactionHash)
  } catch {
    return null
  }
}

export async function verifyPaymentReceipt(transactionHash) {
  if (!/^0x[0-9a-f]{64}$/i.test(transactionHash))
    return { status: "invalid", error: "Enter a 32-byte transaction hash." }
  try {
    const config = loadConfig()
    const cwd = process.cwd()
    const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
    const manifest =
      process.env.GUARDIAN_DEPLOYMENT_JSON ||
      (await readFile(
        join(root, "deployments", `${config.profile}.json`),
        "utf8"
      ))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({
      transport: http(config.rpcUrl, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 20000,
        retryCount: 2,
      }),
    })
    const result = await readPaymentReceipt(
      client,
      deployment,
      transactionHash,
      config.confirmations
    )
    if (result.status === "pending")
      return (await persistedRelayOutcome(transactionHash)) || result
    return result
  } catch {
    return {
      status: "unavailable",
      error: "Payment evidence is currently unavailable.",
    }
  }
}
