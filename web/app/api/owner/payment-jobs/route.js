import {
  authorizeJobRequest,
  callJobsWorker,
  jobError,
  mergePaymentOperationStatus,
  paymentOperationForOwner,
} from "@/server/payments/job-route-auth.mjs"
import { proposalInputProblem } from "@/server/payments/proposal-input.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function response(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })
}

async function readInput(request) {
  const reader = request.body?.getReader()
  if (!reader)
    throw Object.assign(new Error("Missing request body."), { status: 400 })
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 90000) {
      await reader.cancel()
      throw Object.assign(new Error("Payment job request is too large."), {
        status: 413,
      })
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw Object.assign(new Error("Invalid payment job request."), {
      status: 400,
    })
  }
}

export async function POST(request) {
  try {
    const { config, owner, deployment, scope } = await authorizeJobRequest(
      request,
      {
        write: true,
      }
    )
    const contentLength = Number(request.headers.get("content-length") || 0)
    if (contentLength > 90000)
      return response({ error: "Payment job request is too large." }, 413)
    const input = await readInput(request)
    const problem = proposalInputProblem(input)
    if (problem) return response({ error: problem.error }, problem.status)
    const proposalInput = input.proposalInput
    const job = await callJobsWorker({
      action: "create",
      owner,
      chainId: config.chainId,
      vault: deployment.vault,
      operationId: input.operationId.toLowerCase(),
      proposalInput,
    })
    const operation = job?.paymentOperationId
      ? await paymentOperationForOwner(job.paymentOperationId, owner, scope)
      : null
    return response(mergePaymentOperationStatus(job, operation), 200)
  } catch (error) {
    return jobError(error)
  }
}
