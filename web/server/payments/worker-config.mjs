import { readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createPublicClient, http } from "viem"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")

export async function loadWorkerContext() {
  const profile = process.env.GUARDIAN_PROFILE
  const chainId = Number(process.env.EXPECTED_EVM_CHAIN_ID)
  const rpcUrl = process.env.EVM_RPC_URL
  const expectedOwner = process.env.GUARDIAN_EXPECTED_OWNER
  if (!profile || !Number.isSafeInteger(chainId) || !rpcUrl || !expectedOwner)
    throw new Error("Worker chain configuration is incomplete")
  if (
    !process.env.ME_ID_NETWORK ||
    !process.env.ME_ID_LAYER ||
    !process.env.GUARDIAN_ORIGIN
  )
    throw new Error("Worker runtime configuration is incomplete")
  const manifest =
    process.env.GUARDIAN_DEPLOYMENT_JSON ||
    (await readFile(join(root, "deployments", `${profile}.json`), "utf8"))
  const deployment = deploymentFromEnvironment(manifest, chainId)
  const client = createPublicClient({
    transport: http(rpcUrl, {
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
    root,
    chainId,
    rpcUrl,
    expectedOwner,
    deployment,
    confirmations: Number(process.env.CONFIRMATIONS || 1),
    client,
    statePath:
      process.env.GUARDIAN_STATE_PATH ||
      resolve(root, ".guardian", "identity.sqlite"),
  }
}
