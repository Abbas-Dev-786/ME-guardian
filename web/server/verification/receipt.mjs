import "server-only"
import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createPublicClient, http } from "viem"
import { readPaymentReceipt } from "./payment-receipt.mjs"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { deploymentFromEnvironment } from "./deployment.mjs"
import { runtimeEnv } from "../runtime-env.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"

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

// The vault a payment belongs to is read from the transaction itself, then
// proven against the approved factories (or the legacy vault). The caller never
// names it, so a decision cannot be shown under a vault it does not belong to.
// Returns null when the transaction cannot be read yet (it is still pending).
export async function resolveDecisionDeployment(
  client,
  config,
  transactionHash,
  legacyDeployment,
  env = process.env
) {
  let transaction
  try {
    transaction = await client.getTransaction({ hash: transactionHash })
  } catch {
    return null
  }
  const vault = transaction.to
  if (!vault) throw new RejectedVault("Transaction is not a vault call")
  let platform
  try {
    platform = platformFromEnvironment(env, config.chainId)
  } catch {
    // No platform information: only the configured vault can be shown.
    if (vault.toLowerCase() === legacyDeployment.vault.toLowerCase())
      return legacyDeployment
    throw new RejectedVault("Vault is not recognised")
  }
  const tenant = await verifyTenantVault(client, platform, vault)
  return deploymentForTenant(platform, legacyDeployment, tenant)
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
    const env = await runtimeEnv()
    const resolved =
      (await resolveDecisionDeployment(
        client,
        config,
        transactionHash,
        deployment,
        { ...process.env, ...env }
      )) || deployment
    const result = await readPaymentReceipt(
      client,
      resolved,
      transactionHash,
      config.confirmations
    )
    if (result.status === "pending")
      return (await persistedRelayOutcome(transactionHash)) || result
    return result
  } catch (error) {
    if (error instanceof RejectedVault)
      return {
        status: "invalid",
        error:
          "This transaction is not a payment from a vault created by an approved Guardian factory.",
      }
    return {
      status: "unavailable",
      error: "Payment evidence is currently unavailable.",
    }
  }
}
