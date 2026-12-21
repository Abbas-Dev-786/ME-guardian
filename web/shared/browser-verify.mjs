// Browser-side fallback reads for the public verifier.
//
// The hosted Workers read chain 400 server-side. When that path is unavailable
// (for example, the RPC refuses the Worker's egress address), these functions
// run the same verification logic in the judge's browser, which reaches the RPC
// directly. They import only browser-safe modules (viem plus the shared ABIs),
// so no key, database or Node API is involved. They produce the same result
// shapes as the server path, so the presentational components render identically.

import { createPublicClient, http } from "viem"
import { readPaymentReceipt } from "../server/verification/payment-receipt.mjs"
import { readMandate } from "../server/verification/mandate.mjs"
import { deploymentFromEnvironment } from "../server/verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  parsePlatformManifest,
  verifyTenantVault,
} from "../server/vaults/platform.mjs"

function makeClient(rpcUrl) {
  return createPublicClient({
    transport: http(rpcUrl, { timeout: 20000, retryCount: 2 }),
  })
}

// Mirrors resolveDecisionDeployment in server/verification/receipt.mjs, but takes
// the platform manifest as a string instead of reading it from the environment.
async function resolveDeployment(
  client,
  chainId,
  platformJson,
  legacy,
  txHash
) {
  let transaction
  try {
    transaction = await client.getTransaction({ hash: txHash })
  } catch (error) {
    if (error?.name === "TransactionNotFoundError") return null
    throw error
  }
  const vault = transaction.to
  if (!vault) throw new RejectedVault("Transaction is not a vault call")
  let platform
  try {
    platform = parsePlatformManifest(platformJson, chainId)
  } catch {
    if (vault.toLowerCase() === legacy.vault.toLowerCase()) return legacy
    throw new RejectedVault("Vault is not recognised")
  }
  const tenant = await verifyTenantVault(client, platform, vault)
  return deploymentForTenant(platform, legacy, tenant)
}

export async function browserPaymentReceipt({
  rpcUrl,
  chainId,
  confirmations,
  deploymentJson,
  platformJson,
  transactionHash,
}) {
  if (!/^0x[0-9a-f]{64}$/i.test(transactionHash))
    return { status: "invalid", error: "Enter a 32-byte transaction hash." }
  try {
    const client = makeClient(rpcUrl)
    const legacy = deploymentFromEnvironment(deploymentJson, chainId)
    let deployment
    try {
      deployment =
        (await resolveDeployment(
          client,
          chainId,
          platformJson || "",
          legacy,
          transactionHash
        )) || legacy
    } catch (error) {
      if (error instanceof RejectedVault)
        return {
          status: "invalid",
          error:
            "This transaction is not a payment from a vault created by an approved Guardian factory.",
        }
      throw error
    }
    return await readPaymentReceipt(
      client,
      deployment,
      transactionHash,
      confirmations
    )
  } catch {
    return {
      status: "unavailable",
      error: "Payment evidence is currently unavailable.",
    }
  }
}

export async function browserMandate({
  rpcUrl,
  chainId,
  deploymentJson,
  observationJson,
  agentId,
}) {
  const client = makeClient(rpcUrl)
  const deployment = deploymentFromEnvironment(deploymentJson, chainId)
  let observation = null
  try {
    observation = observationJson ? JSON.parse(observationJson) : null
  } catch {
    observation = null
  }
  return readMandate(client, deployment, BigInt(agentId), observation)
}
