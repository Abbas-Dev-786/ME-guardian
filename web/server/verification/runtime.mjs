import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createPublicClient, getAddress, http } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { readMandate } from "./mandate.mjs"

export async function verifiedMandate(agentId) {
  const config = loadConfig()
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  const manifest = JSON.parse(
    await readFile(join(root, "deployments", `${config.profile}.json`), "utf8")
  )
  if (manifest.chainId !== config.chainId)
    throw new Error("Unexpected deployment chain")
  const deployment = {
    chainId: manifest.chainId,
    identityRegistry: getAddress(manifest.identityRegistry),
    passportRegistry: getAddress(manifest.passportRegistry),
    vault: getAddress(manifest.vault),
  }
  let observation = null
  try {
    const status = JSON.parse(
      await readFile(join(root, "evidence", "gate1", "status.json"), "utf8")
    )
    if (status["ID-02"]?.status === "PASS") observation = status["ID-02"].proof
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const client = createPublicClient({
    transport: http(config.rpcUrl, { timeout: 10000, retryCount: 0 }),
  })
  return readMandate(client, deployment, agentId, observation)
}
