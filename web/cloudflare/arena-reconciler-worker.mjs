import { createPublicClient, http, getAddress } from "viem"
import { createArenaStore } from "../server/arena/d1-store.mjs"
import { reconcileArenaPending } from "../server/arena/reconcile.mjs"
import { deploymentFromEnvironment } from "../server/verification/deployment.mjs"

const worker = {
  async fetch() {
    return new Response("Not found", { status: 404 })
  },

  async scheduled(_controller, env, context) {
    context.waitUntil(runArenaReconciliation(env))
  },
}

export default worker

export async function runArenaReconciliation(env) {
  const chainId = Number(env.GUARDIAN_ARENA_CHAIN_ID)
  if (
    chainId !== 400 ||
    !env.GUARDIAN_ARENA_RPC_URL ||
    !env.GUARDIAN_ARENA_OWNER ||
    !env.GUARDIAN_ARENA_DEPLOYMENT_JSON ||
    !env.GUARDIAN_IDENTITY_DB
  )
    throw new Error("Arena reconciler is not configured")
  const deployment = {
    ...deploymentFromEnvironment(env.GUARDIAN_ARENA_DEPLOYMENT_JSON, chainId),
    chainId,
    confirmations: Number(env.GUARDIAN_ARENA_CONFIRMATIONS || 1),
  }
  const owner = getAddress(env.GUARDIAN_ARENA_OWNER)
  const client = createPublicClient({
    transport: http(env.GUARDIAN_ARENA_RPC_URL, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout: 15_000,
      retryCount: 1,
    }),
  })
  if ((await client.getChainId()) !== chainId)
    throw new Error("Arena reconciler RPC chain mismatch")
  const store = createArenaStore(env.GUARDIAN_IDENTITY_DB)
  return reconcileArenaPending({ client, deployment, store, owner })
}
