import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { getAddress } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { readMandate } from "./mandate.mjs"
import { deploymentFromEnvironment } from "./deployment.mjs"
import { runtimeEnv } from "../runtime-env.mjs"
import {
  deploymentForTenant,
  parsePlatformManifest,
  verifyTenantVault,
} from "../vaults/platform.mjs"
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import { withVerificationRpc } from "./rpc.mjs"

export async function configuredMandateId() {
  const config = loadConfig()
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  try {
    const manifest = JSON.parse(
      process.env.GUARDIAN_DEPLOYMENT_JSON ||
        (await readFile(
          join(root, "deployments", `${config.profile}.json`),
          "utf8"
        ))
    )
    if (manifest.owner) {
      const env = await runtimeEnv()
      const row = await env.GUARDIAN_IDENTITY_DB.prepare(
        "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
      )
        .bind(manifest.owner)
        .first()
      if (/^[1-9][0-9]{0,77}$/.test(row?.setting_value || ""))
        return row.setting_value
    }
  } catch {
    // A configured public ID can still be used when the local store is unavailable.
  }
  return process.env.GUARDIAN_AGENT_ID
}

// Resolves a vault named by the caller against the platform manifest and the
// factory that created it. Anything else is refused.
async function tenantDeployment(client, config, root, base, vault, settings) {
  // Hosted values come from the Worker bindings; local runs fall back to the file.
  const env = settings || (await runtimeEnv().catch(() => ({})))
  const text =
    env.GUARDIAN_PLATFORM_JSON ||
    process.env.GUARDIAN_PLATFORM_JSON ||
    (await readFile(
      join(root, "deployments", `platform-${config.profile}.json`),
      "utf8"
    ))
  const platform = parsePlatformManifest(text, config.chainId)
  const tenant = await verifyTenantVault(client, platform, vault)
  return deploymentForTenant(platform, base, tenant)
}

export async function verifiedMandate(agentId, vaultInput, options = {}) {
  const config = options.config || loadConfig()
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  const manifest =
    options.manifest ||
    process.env.GUARDIAN_DEPLOYMENT_JSON ||
    (await readFile(
      join(root, "deployments", `${config.profile}.json`),
      "utf8"
    ))
  const deployment = deploymentFromEnvironment(manifest, config.chainId)
  let observation = null
  try {
    if (process.env.GUARDIAN_IDENTITY_OBSERVATION_JSON) {
      observation = JSON.parse(process.env.GUARDIAN_IDENTITY_OBSERVATION_JSON)
    } else if (!options.manifest && !process.env.GUARDIAN_DEPLOYMENT_JSON) {
      const status = JSON.parse(
        await readFile(join(root, "evidence", "gate1", "status.json"), "utf8")
      )
      if (status["ID-03"]?.status === "PASS")
        observation = status["ID-03"].proof?.observation
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const env = options.env || {
    ...process.env,
    ...(await runtimeEnv().catch(() => ({}))),
  }
  return withVerificationRpc({
    config,
    env,
    primaryOptions: { timeout: 20000, retryCount: 2 },
    ...(options.makeClient ? { makeClient: options.makeClient } : {}),
    read: async (client, { backup, head }) => {
      let currentDeployment = deployment
      let currentObservation = observation
      if (vaultInput) {
        currentDeployment = await tenantDeployment(
          client,
          config,
          root,
          deployment,
          vaultInput,
          env
        )
        // Archived ID-03 evidence belongs to the legacy vault only.
        if (
          getAddress(currentDeployment.vault) !== getAddress(deployment.vault)
        )
          currentObservation = null
      }
      try {
        const mandate = await client.readContract({
          address: currentDeployment.passportRegistry,
          abi: passportAbi,
          functionName: "getMandate",
          args: [agentId],
        })
        const claim = await client.readContract({
          address: currentDeployment.identityRegistry,
          abi: identityAbi,
          functionName: "getClaim",
          args: [mandate.claimHash],
        })
        const row = await env.GUARDIAN_IDENTITY_DB.prepare(
          "SELECT checked_at FROM identity_observations WHERE lower(address)=lower(?) AND lower(replace(evidence_digest,'0x',''))=lower(?) ORDER BY checked_at DESC LIMIT 1"
        )
          .bind(mandate.owner, claim.evidenceDigest.slice(2))
          .first()
        if (row)
          currentObservation = {
            status: "associated",
            address: mandate.owner,
            evidenceDigest: claim.evidenceDigest,
            checkedAt: row.checked_at,
          }
      } catch {
        // Archived or externally supplied evidence remains available.
      }
      const mandate = await readMandate(
        client,
        currentDeployment,
        agentId,
        currentObservation,
        backup ? head.number : undefined
      )
      if (
        backup &&
        mandate.source.blockHash.toLowerCase() !== head.hash.toLowerCase()
      )
        throw new Error("Block was reorganized")
      return backup ? { ...mandate, readSource: "backup" } : mandate
    },
  })
}
