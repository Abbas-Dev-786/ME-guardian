import { createHash } from "node:crypto"
import { getAddress, isAddress } from "viem"
import { consumeBudget } from "../identity/lookup-budget.mjs"
import { clientBudgetKey } from "../client-key.mjs"

export class RateLimited extends Error {
  constructor() {
    super("Too many requests")
    this.name = "RateLimited"
  }
}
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
export async function publicVaultMandates(vaultInput, request = null) {
  if (!isAddress(vaultInput || "", { strict: false }))
    throw new RejectedVault("Invalid vault address")
  const config = loadConfig()
  const env = { ...process.env, ...(await runtimeEnv()) }
  // Public and unauthenticated: bound the work one client can cause.
  if (
    !(await consumeBudget(
      env.GUARDIAN_IDENTITY_DB,
      request
        ? clientBudgetKey(request, "verify-ip")
        : `verify-ip:${createHash("sha256").update("local").digest("hex")}`,
      Date.now(),
      20
    ))
  )
    throw new RateLimited()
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
  const { mandates, block, complete, truncated, frozen } =
    await currentMandates({
      client,
      db: env.GUARDIAN_IDENTITY_DB,
      chainId: config.chainId,
      passportRegistry: deployment.passportRegistry,
      vault: tenant.vault,
      fromBlock,
      confirmations: config.confirmations || 1,
      // At most 3 log windows per request; the cursor carries on next time.
      maxWindows: 3,
      maxMandates: 50,
    })
  const active = activeOf(mandates)
  const canPayNow = mandates.filter((m) => m.canPayNow)
  const selected = mandates.find((m) => m.selected)
  return {
    chainId: config.chainId,
    vault: tenant.vault,
    owner: tenant.owner,
    source: tenant.source,
    // Every mandate on chain, and which one Guardian acts through
    // (selectedByGuardian). Agent IDs and signers are public chain data; the
    // owner's names for agents stay private.
    mandates: mandates.map((m) => {
      const { selected: isSelected, label, ...rest } = m
      void label
      return { ...rest, selectedByGuardian: isSelected === true }
    }),
    selectedAgentId: selected?.agentId ?? null,
    // Counted over the mandates listed. While `complete` is false, unlisted
    // mandates may be active too: activeCount is then only a lower bound, and
    // multipleActive false does not mean a single active mandate.
    activeCount: active.length,
    activeCountIsLowerBound: !complete,
    multipleActive: active.length > 1,
    // While true, no mandate can pay: the vault refuses every payment until
    // the owner unfreezes it. Mandates stay `active` (they count toward the
    // one-active rule) because they pay again after the unfreeze.
    frozen,
    // Mandates listed that can pay at `checkedAt`, by the same rule as the
    // single-mandate verifier (each mandate's `authorization` is "Active").
    // A lower bound while `complete` is false, like activeCount.
    canPayNowCount: canPayNow.length,
    // While false, older enrollments are still being indexed (ask again), or
    // the vault has more mandates than one response lists (`truncated`).
    complete,
    // True when the vault has more open (not yet confirmed revoked or expired)
    // mandates than one response can check.
    truncated,
    checkedAt: { number: block.number.toString(), hash: block.hash },
  }
}
