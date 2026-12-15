import "server-only"
import { createHash } from "node:crypto"
import { createPublicClient, getAddress, http } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import { callJobsBinding } from "@/server/payments/jobs-binding.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { isHostedRuntime } from "@/server/runtime-env.mjs"

const cloudflareRuntime = () => isHostedRuntime()
const paymentStatuses = new Set([
  "queued",
  "processing",
  "signing-requested",
  "signed",
  "relaying",
  "submission-unknown",
  "submitted",
  "confirming",
  "confirmed-executed",
  "confirmed-denied",
  "reverted",
  "replaced",
  "dropped",
  "orphaned",
  "ambiguous",
  "unavailable",
  "failed",
])

async function openSessionStore() {
  const state = await openOwnerState()
  return { db: state.db, env: state.env }
}

export async function paymentOperationForOwner(operationId, owner) {
  const { db } = await openSessionStore()
  try {
    return await db
      .prepare(
        "SELECT status FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId, getAddress(owner).toLowerCase())
  } finally {
    db.close()
  }
}

export function mergePaymentOperationStatus(job, operation) {
  if (!job || !operation) return job
  return {
    ...job,
    status: paymentStatuses.has(operation.status)
      ? operation.status
      : "submitted",
  }
}

export async function authorizeJobRequest(request, { write = false } = {}) {
  const config = loadConfig()
  if (
    request.headers.get("host") !== new URL(config.origin).host ||
    (write && request.headers.get("origin") !== config.origin)
  )
    throw Object.assign(new Error("Origin rejected"), { status: 403 })
  const { db, env } = await openSessionStore()
  try {
    const token = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)?.[1]
    if (!token)
      throw Object.assign(new Error("Session required"), { status: 401 })
    const session = await db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .get(createHash("sha256").update(token).digest("hex"), Date.now())
    const expectedOwner = env.GUARDIAN_EXPECTED_OWNER
    if (
      !session ||
      !expectedOwner ||
      getAddress(session.address) !== getAddress(expectedOwner)
    )
      throw Object.assign(new Error("Owner session required"), { status: 401 })
    // Local runs read the manifest into GUARDIAN_DEPLOYMENT_JSON (runtime-env.mjs).
    const manifest = env.GUARDIAN_DEPLOYMENT_JSON
    if (!manifest) throw new Error("Deployment configuration is unavailable")
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({
      transport: http(config.rpcUrl, {
        fetchOptions: cloudflareRuntime()
          ? {
              headers: {
                accept: "application/json",
                "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
              },
            }
          : undefined,
        timeout: 15000,
        retryCount: 1,
      }),
    })
    if ((await client.getChainId()) !== config.chainId)
      throw new Error("Configured RPC chain mismatch")
    const owner = getAddress(session.address)
    if (
      getAddress(
        await client.readContract({
          address: deployment.vault,
          abi: vaultAbi,
          functionName: "owner",
        })
      ) !== owner
    )
      throw Object.assign(new Error("Owner session required"), { status: 401 })
    return { config, owner, deployment }
  } finally {
    db.close()
  }
}

export async function callJobsWorker(payload) {
  return callHostedJobsWorker(payload)
}

async function callHostedJobsWorker(payload) {
  const { env } = await openOwnerState()
  return callJobsBinding(
    env.GUARDIAN_JOBS,
    env.GUARDIAN_JOBS_SERVICE_TOKEN,
    payload
  )
}

export function jobError(error) {
  const status =
    error?.status ||
    error?.statusCode ||
    (error?.code === "IDEMPOTENCY_CONFLICT" ? 409 : 503)
  // Only deliberate HTTP errors carry a client-facing message; unexpected
  // internal errors return a generic message.
  const expected = Boolean(
    error?.status || error?.statusCode || error?.code === "IDEMPOTENCY_CONFLICT"
  )
  return Response.json(
    {
      error:
        expected && error?.message
          ? error.message
          : "Payment jobs unavailable.",
    },
    {
      status,
      headers: { "Cache-Control": "no-store, private" },
    }
  )
}
