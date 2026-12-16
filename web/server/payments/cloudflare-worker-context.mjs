import { createPublicClient, http } from "viem"
import { getAddress } from "viem"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"

export async function paymentWorkerContext(env) {
  const chainId = Number(env.EXPECTED_EVM_CHAIN_ID)
  if (
    !Number.isSafeInteger(chainId) ||
    !env.EVM_RPC_URL ||
    !env.GUARDIAN_EXPECTED_OWNER ||
    !env.GUARDIAN_DEPLOYMENT_JSON ||
    !env.GUARDIAN_IDENTITY_DB
  )
    throw new Error("Payment worker configuration is incomplete")
  const deployment = deploymentFromEnvironment(
    env.GUARDIAN_DEPLOYMENT_JSON,
    chainId
  )
  const client = createPublicClient({
    transport: http(env.EVM_RPC_URL, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout: 15000,
      retryCount: 1,
    }),
  })
  if ((await client.getChainId()) !== chainId)
    throw new Error("Worker RPC chain mismatch")
  return {
    chainId,
    rpcUrl: env.EVM_RPC_URL,
    expectedOwner: env.GUARDIAN_EXPECTED_OWNER,
    deployment,
    client,
  }
}

// The chain and contracts one stored payment operation runs against.
//
// A pinned deployment (GUARDIAN_EXPECTED_OWNER set, as the arena Workers are)
// keeps its single owner and vault. Every other deployment is multi-tenant: the
// vault comes from the operation row, and is re-verified on chain here, against
// the approved factories, before the Worker signs or relays anything.
export async function paymentOperationContext(env, { row, owner }) {
  if (env.GUARDIAN_EXPECTED_OWNER) {
    const context = await paymentWorkerContext(env)
    return { ...context, tenant: null }
  }
  const chainId = Number(env.EXPECTED_EVM_CHAIN_ID)
  if (!Number.isSafeInteger(chainId) || !env.EVM_RPC_URL)
    throw new Error("Payment worker configuration is incomplete")
  const client = createPublicClient({
    transport: http(env.EVM_RPC_URL, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout: 15000,
      retryCount: 1,
    }),
  })
  if ((await client.getChainId()) !== chainId)
    throw new Error("Worker RPC chain mismatch")
  const platform = platformFromEnvironment(env, chainId)
  // Rows written before vaults were recorded belong to the legacy vault.
  const vault = row.vault_address
    ? getAddress(row.vault_address)
    : platform.legacy?.vault
  if (!vault) throw new Error("Payment operation has no vault")
  if (
    row.chain_id !== null &&
    row.chain_id !== undefined &&
    Number(row.chain_id) !== chainId
  )
    throw new Error("Payment operation is for another chain")
  let tenant
  try {
    tenant = await verifyTenantVault(client, platform, vault)
  } catch (error) {
    if (error instanceof RejectedVault)
      throw new Error("Payment operation vault is not recognised")
    throw error
  }
  if (tenant.owner !== getAddress(owner))
    throw new Error("Payment operation owner does not own this vault")
  const legacy = env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, chainId)
    : null
  return {
    chainId,
    rpcUrl: env.EVM_RPC_URL,
    expectedOwner: tenant.owner,
    deployment: deploymentForTenant(platform, legacy, tenant),
    client,
    tenant,
  }
}
