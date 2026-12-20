import { proposePayment } from "../model/propose.mjs"

function rejectAuthority() {
  return Object.assign(new Error("Payment job authority mismatch"), {
    statusCode: 403,
  })
}

// A pinned deployment (context.expectedOwner set, as for the arena) serves one
// owner and vault. Otherwise the app route has already verified, on chain, that
// the session wallet owns the vault; this Worker has no RPC by design, so it
// keeps every row scoped to the (owner, chain, vault) the route names.
const address = /^0x[0-9a-fA-F]{40}$/
function authorised(context, input, { vault = true } = {}) {
  if (!address.test(input?.owner || "")) return false
  if (context.expectedOwner) {
    if (input.owner.toLowerCase() !== context.expectedOwner.toLowerCase())
      return false
    if (!vault) return true
    return (
      input.chainId === context.chainId &&
      input.vault?.toLowerCase() === context.deployment.vault.toLowerCase()
    )
  }
  return (
    !vault ||
    (input.chainId === context.chainId && address.test(input.vault || ""))
  )
}

// When a retry may not call the provider yet, report the time still to wait.
// When no retries remain, drop the countdown: repeating the same operation
// will not call the provider again.
function withRetryHint(job, now) {
  if (job?.status !== "provider-rate-limited" || !job.model) return job
  const model = { ...job.model }
  delete model.retryAfterSeconds
  if (!job.retryable) return { ...job, model }
  return {
    ...job,
    model: {
      ...model,
      retryAfterSeconds: Math.max(0, Math.ceil((job.retryAt - now) / 1000)),
    },
  }
}

export function createJobsHandler({
  context,
  jobs,
  propose = proposePayment,
  clock = Date.now,
}) {
  return async (input) => {
    if (input?.action === "get") {
      if (!authorised(context, input, { vault: false })) throw rejectAuthority()
      return await jobs.get({
        jobId: input.jobId,
        owner: input.owner,
        vault: context.expectedOwner ? undefined : input.vault,
      })
    }
    if (input?.action === "attach-payment") {
      if (!authorised(context, input, { vault: false })) throw rejectAuthority()
      return {
        attached: await jobs.attachPaymentOperation(
          input.jobId,
          input.owner,
          input.paymentOperationId,
          context.expectedOwner ? undefined : input.vault
        ),
      }
    }
    if (input?.action !== "create") throw new Error("Invalid job action")
    if (!authorised(context, input)) throw rejectAuthority()
    // Each owner, and the platform as a whole, gets a daily number of model
    // jobs, so no tenant can use up the shared model budget. A retry of an
    // existing job is answered without counting; claim() bounds how often a
    // provider failure may be retried.
    const job = await jobs.create({
      owner: input.owner,
      chainId: input.chainId,
      vault: input.vault,
      operationId: input.operationId,
      input: input.proposalInput,
      limits: {
        owner: context.modelJobsPerDay || 20,
        global: context.modelJobsGlobalPerDay || 500,
      },
    })
    const claimedAt = clock()
    if (!(await jobs.claim(job.jobId, input.owner, { now: claimedAt })))
      return withRetryHint(
        await jobs.get({ jobId: job.jobId, owner: input.owner }),
        claimedAt
      )
    try {
      const result = await propose(input.proposalInput)
      const status = {
        proposal: "proposal-ready",
        refused: "refused",
        invalid_output: "invalid-output",
        request_too_large: "request-too-large",
        provider_request_too_large: "provider-request-too-large",
        provider_rate_limited: "provider-rate-limited",
        provider_unavailable: "provider-unavailable",
      }[result.kind]
      // A write that lost its lease (another claimer took over) is dropped.
      const written = await jobs.update(job.jobId, input.owner, status, {
        proposal: result.kind === "proposal" ? result.proposal : undefined,
        errorCode:
          result.kind === "provider_rate_limited"
            ? "rate-limit"
            : result.kind === "provider_request_too_large"
              ? "request-too-large"
              : undefined,
        result,
        leaseAt: claimedAt,
        now: clock(),
      })
      const current = await jobs.get({ jobId: job.jobId, owner: input.owner })
      return withRetryHint(
        written ? { ...current, model: result } : current,
        clock()
      )
    } catch {
      await jobs.update(job.jobId, input.owner, "failed", {
        errorCode: "processing-failed",
        leaseAt: claimedAt,
        now: clock(),
      })
      return await jobs.get({ jobId: job.jobId, owner: input.owner })
    }
  }
}
