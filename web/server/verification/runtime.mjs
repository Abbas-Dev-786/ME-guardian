import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { resolve } from "node:path"
import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { createPublicClient, http } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { readMandate } from "./mandate.mjs"
import { deploymentFromEnvironment } from "./deployment.mjs"
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }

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
    if (process.env.GUARDIAN_RUNTIME === "cloudflare" && manifest.owner) {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare")
      const { env } = await getCloudflareContext({ async: true })
      const row = await env.GUARDIAN_IDENTITY_DB.prepare(
        "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
      )
        .bind(manifest.owner)
        .first()
      if (/^[1-9][0-9]{0,77}$/.test(row?.setting_value || ""))
        return row.setting_value
      return process.env.GUARDIAN_AGENT_ID
    }
    const path =
      process.env.GUARDIAN_STATE_PATH ||
      resolve(root, ".guardian", "identity.sqlite")
    if (manifest.owner && existsSync(/*turbopackIgnore: true*/ path)) {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const row = db
          .prepare(
            "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
          )
          .get(manifest.owner)
        if (/^[1-9][0-9]{0,77}$/.test(row?.setting_value || ""))
          return row.setting_value
      } finally {
        db.close()
      }
    }
  } catch {
    // A configured public ID can still be used when the local store is unavailable.
  }
  return process.env.GUARDIAN_AGENT_ID
}

export async function verifiedMandate(agentId) {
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
  let observation = null
  try {
    if (process.env.GUARDIAN_IDENTITY_OBSERVATION_JSON) {
      observation = JSON.parse(process.env.GUARDIAN_IDENTITY_OBSERVATION_JSON)
    } else if (!process.env.GUARDIAN_DEPLOYMENT_JSON) {
      const status = JSON.parse(
        await readFile(join(root, "evidence", "gate1", "status.json"), "utf8")
      )
      if (status["ID-03"]?.status === "PASS")
        observation = status["ID-03"].proof?.observation
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const client = createPublicClient({
    transport: http(config.rpcUrl, {
      timeout: 20000,
      retryCount: 2,
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
    }),
  })
  try {
    const mandate = await client.readContract({
      address: deployment.passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [agentId],
    })
    const claim = await client.readContract({
      address: deployment.identityRegistry,
      abi: identityAbi,
      functionName: "getClaim",
      args: [mandate.claimHash],
    })
    if (process.env.GUARDIAN_RUNTIME === "cloudflare") {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare")
      const { env } = await getCloudflareContext({ async: true })
      const row = await env.GUARDIAN_IDENTITY_DB.prepare(
        "SELECT checked_at FROM identity_observations WHERE lower(address)=lower(?) AND lower(replace(evidence_digest,'0x',''))=lower(?) ORDER BY checked_at DESC LIMIT 1"
      )
        .bind(mandate.owner, claim.evidenceDigest.slice(2))
        .first()
      if (row)
        observation = {
          status: "associated",
          address: mandate.owner,
          evidenceDigest: claim.evidenceDigest,
          checkedAt: row.checked_at,
        }
    } else {
      const statePath =
        process.env.GUARDIAN_STATE_PATH ||
        resolve(root, ".guardian", "identity.sqlite")
      if (existsSync(/*turbopackIgnore: true*/ statePath)) {
        const db = new DatabaseSync(statePath, { readOnly: true })
        try {
          const row = db
            .prepare(
              "SELECT checked_at FROM identity_observations WHERE lower(address)=lower(?) AND lower(evidence_digest)=lower(?) ORDER BY checked_at DESC LIMIT 1"
            )
            .get(mandate.owner, claim.evidenceDigest.replace(/^0x/, ""))
          if (row)
            observation = {
              status: "associated",
              address: mandate.owner,
              evidenceDigest: claim.evidenceDigest,
              checkedAt: row.checked_at,
            }
        } finally {
          db.close()
        }
      }
    }
  } catch {
    // Archived or externally supplied evidence remains available as a fallback.
  }
  return readMandate(client, deployment, agentId, observation)
}
