import "server-only"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { createPublicClient, getAddress, http } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import { openPaymentDatabase } from "@/server/payments/storage.mjs"
import { callWorker } from "@/server/payments/worker-http.mjs"

function openDatabase() {
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  return { root, db: openPaymentDatabase(root).db }
}

export async function authorizeJobRequest(request, { write = false } = {}) {
  const config = loadConfig()
  if (
    request.headers.get("host") !== new URL(config.origin).host ||
    (write && request.headers.get("origin") !== config.origin)
  )
    throw Object.assign(new Error("Origin rejected"), { status: 403 })
  const { root, db } = openDatabase()
  try {
    const token = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)?.[1]
    if (!token)
      throw Object.assign(new Error("Session required"), { status: 401 })
    const session = db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .get(createHash("sha256").update(token).digest("hex"), Date.now())
    const expectedOwner = process.env.GUARDIAN_EXPECTED_OWNER
    if (
      !session ||
      !expectedOwner ||
      getAddress(session.address) !== getAddress(expectedOwner)
    )
      throw Object.assign(new Error("Owner session required"), { status: 401 })
    const manifest =
      process.env.GUARDIAN_DEPLOYMENT_JSON ||
      (await readFile(
        join(root, "deployments", `${config.profile}.json`),
        "utf8"
      ))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({
      transport: http(config.rpcUrl, { timeout: 15000, retryCount: 1 }),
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
  let token = process.env.GUARDIAN_JOBS_AUTH_TOKEN
  let workerUrl = process.env.GUARDIAN_JOBS_URL
  if (!token) {
    const cwd = process.cwd()
    const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
    try {
      const settings = await readFile(
        join(root, ".guardian/web-jobs.env"),
        "utf8"
      )
      for (const line of settings.split(/\r?\n/)) {
        const tokenMatch = line.match(
          /^\s*GUARDIAN_JOBS_AUTH_TOKEN\s*=\s*(.*?)\s*$/
        )
        const urlMatch = line.match(/^\s*GUARDIAN_JOBS_URL\s*=\s*(.*?)\s*$/)
        if (tokenMatch) token = tokenMatch[1]
        if (urlMatch) workerUrl = urlMatch[1]
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  return callWorker(
    workerUrl || "http://127.0.0.1:4313",
    token,
    "/jobs",
    payload,
    60000
  )
}

export function jobError(error) {
  const status =
    error?.status ||
    error?.statusCode ||
    (error?.code === "IDEMPOTENCY_CONFLICT" ? 409 : 503)
  return Response.json(
    { error: error?.message || "Payment jobs unavailable." },
    {
      status,
      headers: { "Cache-Control": "no-store, private" },
    }
  )
}
