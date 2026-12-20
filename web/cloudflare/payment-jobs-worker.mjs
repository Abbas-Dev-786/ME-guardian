import { proposePayment } from "../services/model/propose.mjs"
import { createJobsHandler } from "../services/jobs/handler.mjs"
import { openD1JobStore } from "../server/payments/cloudflare-job-store.mjs"
import { deploymentFromEnvironment } from "../server/verification/deployment.mjs"
import { authorizedPaymentWorkerRequest } from "./payment-worker-auth.mjs"
import { runJobsRetention } from "../server/retention.mjs"

const MAX_BODY_BYTES = 90000

// Private Worker: reachable only through the app's service binding. Its D1
// binding contains proposal jobs only; it cannot read owner or payment state.
// Authority checks use public configuration, so proposals stay available
// during an RPC outage.
export function jobsWorkerContext(env) {
  const chainId = Number(env.EXPECTED_EVM_CHAIN_ID)
  if (!Number.isSafeInteger(chainId) || !env.GUARDIAN_JOBS_DB)
    throw new Error("Jobs worker configuration is incomplete")
  const modelJobsPerDay = Number(env.GUARDIAN_MODEL_JOBS_PER_UTC_DAY || 20)
  const modelJobsGlobalPerDay = Number(
    env.GUARDIAN_MODEL_JOBS_GLOBAL_PER_UTC_DAY || 500
  )
  if (
    !Number.isSafeInteger(modelJobsPerDay) ||
    modelJobsPerDay < 1 ||
    !Number.isSafeInteger(modelJobsGlobalPerDay) ||
    modelJobsGlobalPerDay < 1
  )
    throw new Error("Jobs worker configuration is incomplete")
  // Without a pinned owner this Worker serves every tenant, scoped per request.
  if (!env.GUARDIAN_EXPECTED_OWNER)
    return {
      chainId,
      expectedOwner: null,
      deployment: null,
      modelJobsPerDay,
      modelJobsGlobalPerDay,
    }
  if (!env.GUARDIAN_DEPLOYMENT_JSON)
    throw new Error("Jobs worker configuration is incomplete")
  return {
    chainId,
    modelJobsPerDay,
    modelJobsGlobalPerDay,
    expectedOwner: env.GUARDIAN_EXPECTED_OWNER,
    deployment: deploymentFromEnvironment(
      env.GUARDIAN_DEPLOYMENT_JSON,
      chainId
    ),
  }
}

// The model module reads its key and model ID from process.env, and its hash
// is pinned by the Groq qualification, so it is not modified for Workers.
function exposeModelSettings(env) {
  if (typeof process === "undefined" || !process.env) return
  if (env.GROQ_API_KEY && !process.env.GROQ_API_KEY)
    process.env.GROQ_API_KEY = env.GROQ_API_KEY
  if (env.GUARDIAN_MODEL_ID && !process.env.GUARDIAN_MODEL_ID)
    process.env.GUARDIAN_MODEL_ID = env.GUARDIAN_MODEL_ID
}

export function createJobsWorker({ propose = proposePayment } = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url)
      if (request.method !== "POST")
        return Response.json({ error: "Not found" }, { status: 404 })
      if (url.pathname === "/arena-proposal") {
        if (
          !authorizedPaymentWorkerRequest(
            request,
            env.GUARDIAN_ARENA_SERVICE_TOKEN
          )
        )
          return Response.json({ error: "Unauthorized" }, { status: 401 })
        try {
          if (!env.GROQ_API_KEY) throw new Error("Model unavailable")
          const bytes = new Uint8Array(await request.arrayBuffer())
          if (bytes.byteLength > 4096)
            return Response.json(
              { error: "Request too large" },
              { status: 413 }
            )
          const input = JSON.parse(new TextDecoder().decode(bytes))
          if (typeof input?.documentText !== "string")
            return Response.json(
              { error: "Invalid document text" },
              { status: 400 }
            )
          if (new TextEncoder().encode(input.documentText).byteLength > 3500)
            return Response.json(
              { error: "Request too large" },
              { status: 413 }
            )
          if (
            !env.GUARDIAN_ARENA_PAYEE_ID ||
            !env.GUARDIAN_ARENA_CURRENCY_LABEL ||
            !/^\d{1,3}$/.test(env.GUARDIAN_ARENA_ASSET_DECIMALS || "")
          )
            throw new Error("Arena proposal settings are incomplete")
          exposeModelSettings(env)
          const result = await propose({
            documentText: input.documentText,
            supplierDisplayId: env.GUARDIAN_ARENA_PAYEE_ID,
            currencyLabel: env.GUARDIAN_ARENA_CURRENCY_LABEL,
            decimals: Number(env.GUARDIAN_ARENA_ASSET_DECIMALS),
          })
          return Response.json(result, {
            headers: { "cache-control": "no-store" },
          })
        } catch {
          return Response.json(
            { error: "Arena proposal unavailable" },
            { status: 503 }
          )
        }
      }
      // Daily retention, called by the ops Worker with the jobs service token.
      if (url.pathname === "/retention") {
        if (
          !authorizedPaymentWorkerRequest(
            request,
            env.GUARDIAN_JOBS_SERVICE_TOKEN
          )
        )
          return Response.json({ error: "Unauthorized" }, { status: 401 })
        return Response.json(
          await runJobsRetention({ db: env.GUARDIAN_JOBS_DB })
        )
      }
      if (url.pathname !== "/jobs")
        return Response.json({ error: "Not found" }, { status: 404 })
      if (
        !authorizedPaymentWorkerRequest(
          request,
          env.GUARDIAN_JOBS_SERVICE_TOKEN
        )
      )
        return Response.json({ error: "Unauthorized" }, { status: 401 })
      if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES)
        return Response.json({ error: "Request too large" }, { status: 413 })
      let context, jobs
      try {
        context = jobsWorkerContext(env)
        jobs = openD1JobStore(env.GUARDIAN_JOBS_DB)
      } catch {
        return Response.json(
          { error: "jobs operation could not be completed" },
          { status: 503 }
        )
      }
      try {
        const bytes = new Uint8Array(await request.arrayBuffer())
        if (bytes.byteLength > MAX_BODY_BYTES)
          return Response.json({ error: "Request too large" }, { status: 413 })
        const input = JSON.parse(new TextDecoder().decode(bytes))
        if (input?.action === "create" && !env.GROQ_API_KEY) {
          // Without a model key, only a retry of a job that already left the
          // queue can be answered. Anything else needs the model, including a
          // retryable job, which would otherwise use up an attempt.
          const existing = await jobs
            .find({
              owner: input.owner,
              chainId: input.chainId,
              vault: input.vault,
              operationId: input.operationId,
            })
            .catch(() => null)
          if (!existing || existing.status === "queued" || existing.retryable)
            return Response.json(
              { error: "jobs operation could not be completed" },
              { status: 503 }
            )
        }
        exposeModelSettings(env)
        const handler = createJobsHandler({ context, jobs, propose })
        const result = await handler(input)
        return Response.json(result === undefined ? { ok: true } : result, {
          headers: { "cache-control": "no-store" },
        })
      } catch (error) {
        const status =
          error?.code === "IDEMPOTENCY_CONFLICT"
            ? 409
            : Number.isInteger(error?.statusCode)
              ? error.statusCode
              : 400
        return Response.json(
          { error: "jobs operation could not be completed" },
          { status }
        )
      }
    },
  }
}

export default createJobsWorker()
