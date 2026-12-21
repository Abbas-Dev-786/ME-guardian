import { getAddress } from "viem"
import { mandatesForAccess } from "../payments/cloudflare-owner-route.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import { authorizeVaultAccess, createChainClient } from "../vaults/access.mjs"
import { selectedAgent } from "../vaults/agents.mjs"
import { mandateListGap } from "../vaults/mandates.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"

// The chain and D1 reads behind MCP pairing. The handlers take this object as
// `context.chain`, so tests can replace it with a fake the way other tests
// inject `context.client`. Both functions answer with the same shape:
//
//   { owner, vault, legacy, mandates, gap, selected }
//
// `mandates` is the vault's mandate list as `currentMandates` reports it,
// `gap` says why that list may be incomplete (or null), and `selected` is the
// vault's selected agent, or null.

async function describe(env, config, access) {
  const db = env.GUARDIAN_IDENTITY_DB
  const [selected, list] = await Promise.all([
    selectedAgent(db, config.chainId, access.vault),
    mandatesForAccess(db, config, access),
  ])
  return {
    owner: access.owner,
    vault: access.vault,
    legacy: access.tenant.source === "legacy",
    mandates: list.mandates,
    gap: mandateListGap(list),
    selected,
  }
}

export const defaultChain = {
  // The vault a signed-in owner names: session, origin-independent ownership
  // check against the chain and the tenant table. Throws AccessError.
  async ownerState({ request, env, config, client, vault }) {
    const access = await authorizeVaultAccess({
      request,
      state: { env },
      config,
      vault,
      client: client || createChainClient(config),
    })
    return describe(env, config, access)
  },

  // The vault an approved attempt names, without a session: the vault must be
  // a recognised vault whose on-chain owner is `owner`. Returns null when the
  // vault is not recognised or has another owner.
  async vaultState({ env, config, client, vault, owner }) {
    const chain = client || createChainClient(config)
    if ((await chain.getChainId()) !== config.chainId)
      throw new Error("Configured RPC chain mismatch")
    const platform = platformFromEnvironment(env, config.chainId)
    let tenant
    try {
      tenant = await verifyTenantVault(chain, platform, getAddress(vault))
    } catch (error) {
      if (error instanceof RejectedVault) return null
      throw error
    }
    if (tenant.owner !== getAddress(owner)) return null
    const legacy = env.GUARDIAN_DEPLOYMENT_JSON
      ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, config.chainId)
      : null
    return describe(env, config, {
      owner: tenant.owner,
      vault: tenant.vault,
      deployment: deploymentForTenant(platform, legacy, tenant),
      client: chain,
      tenant,
      platform,
    })
  },
}
