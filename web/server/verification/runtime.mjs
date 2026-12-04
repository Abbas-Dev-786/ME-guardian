import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createPublicClient, http } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { readMandate } from "./mandate.mjs"
import { deploymentFromEnvironment } from "./deployment.mjs"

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
  return readMandate(client, deployment, agentId, observation)
}
