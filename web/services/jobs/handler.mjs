import { proposePayment } from "../model/propose.mjs"

function rejectAuthority() {
  return Object.assign(new Error("Payment job authority mismatch"), {
    statusCode: 403,
  })
}

export function createJobsHandler({ context, jobs, propose = proposePayment }) {
  return async (input) => {
    if (input?.action === "get") {
      if (input.owner?.toLowerCase() !== context.expectedOwner.toLowerCase())
        throw rejectAuthority()
      return await jobs.get({ jobId: input.jobId, owner: input.owner })
    }
    if (input?.action === "attach-payment") {
      if (input.owner?.toLowerCase() !== context.expectedOwner.toLowerCase())
        throw rejectAuthority()
      return {
        attached: await jobs.attachPaymentOperation(
          input.jobId,
          input.owner,
          input.paymentOperationId
        ),
      }
    }
    if (input?.action !== "create") throw new Error("Invalid job action")
    if (
      input.owner?.toLowerCase() !== context.expectedOwner.toLowerCase() ||
      input.chainId !== context.chainId ||
      input.vault?.toLowerCase() !== context.deployment.vault.toLowerCase()
    )
      throw rejectAuthority()
    const job = await jobs.create({
      owner: input.owner,
      chainId: input.chainId,
      vault: input.vault,
      operationId: input.operationId,
      input: input.proposalInput,
    })
    const claimedAt = Date.now()
    if (!(await jobs.claim(job.jobId, input.owner, { now: claimedAt })))
      return await jobs.get({ jobId: job.jobId, owner: input.owner })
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
      })
      const current = await jobs.get({ jobId: job.jobId, owner: input.owner })
      return written ? { ...current, model: result } : current
    } catch {
      await jobs.update(job.jobId, input.owner, "failed", {
        errorCode: "processing-failed",
        leaseAt: claimedAt,
      })
      return await jobs.get({ jobId: job.jobId, owner: input.owner })
    }
  }
}
