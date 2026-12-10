import { createPublicClient, http } from "viem"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"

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
