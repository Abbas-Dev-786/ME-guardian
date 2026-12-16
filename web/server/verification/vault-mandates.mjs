import { getAddress, isAddress } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { runtimeEnv } from "../runtime-env.mjs"
import { createChainClient } from "../vaults/access.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"
import { activeOf, currentMandates } from "../vaults/mandates.mjs"

// Public list of every mandate enrolled for a vault, so anyone can see when a
// vault has more than one active agent. Only public chain data is returned.
export async function publicVaultMandates(vaultInput) {
  if (!isAddress(vaultInput || "", { strict: false }))
    throw new RejectedVault("Invalid vault address")
  const config = loadConfig()
  const env = { ...process.env, ...(await runtimeEnv()) }
  const client = createChainClient(config)
  const platform = platformFromEnvironment(env, config.chainId)
  const tenant = await verifyTenantVault(
    client,
    platform,
    getAddress(vaultInput)
  )
  const legacy = env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, config.chainId)
    : null
  const deployment = deploymentForTenant(platform, legacy, tenant)
  let fromBlock = platform.legacy?.createdBlock ?? 0
  if (tenant.source !== "legacy") {
    const row = await env.GUARDIAN_IDENTITY_DB.prepare(
      "SELECT created_block FROM tenant_vaults WHERE chain_id = ? AND vault_address = ?"
    )
      .bind(config.chainId, tenant.vault.toLowerCase())
      .first()
    fromBlock = row
      ? Number(row.created_block)
      : platform.registrySets.find((s) => s.id === tenant.registrySet).factory
          .deployBlock
  }
  const { mandates, block } = await currentMandates({
    client,
    db: env.GUARDIAN_IDENTITY_DB,
    chainId: config.chainId,
    passportRegistry: deployment.passportRegistry,
    vault: tenant.vault,
    fromBlock,
    confirmations: config.confirmations || 1,
  })
  const active = activeOf(mandates)
  return {
    chainId: config.chainId,
    vault: tenant.vault,
    owner: tenant.owner,
    source: tenant.source,
    // Which agent the owner selected in the app is private.
    mandates: mandates.map((m) => {
      const { selected, ...rest } = m
      void selected
      return rest
    }),
    activeCount: active.length,
    multipleActive: active.length > 1,
    checkedAt: { number: block.number.toString(), hash: block.hash },
  }
}
