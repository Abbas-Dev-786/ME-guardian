import {
  authorizeJobRequest,
  callJobsWorker,
  jobError,
  mergePaymentOperationStatus,
  paymentOperationForOwner,
} from "@/server/payments/job-route-auth.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request, { params }) {
  try {
    const { owner, vault, scope } = await authorizeJobRequest(request)
    const { jobId } = await params
    if (!/^[0-9a-f-]{36}$/i.test(jobId))
      return Response.json({ error: "Payment job not found." }, { status: 404 })
    const job = await callJobsWorker({ action: "get", owner, jobId, vault })
    const operation = job?.paymentOperationId
      ? await paymentOperationForOwner(job.paymentOperationId, owner, scope)
      : null
    const current = mergePaymentOperationStatus(job, operation)
    return current
      ? Response.json(current, {
          headers: { "Cache-Control": "no-store, private" },
        })
      : Response.json({ error: "Payment job not found." }, { status: 404 })
  } catch (error) {
    return jobError(error)
  }
}

export async function PATCH(request, { params }) {
  try {
    const { owner, vault, scope } = await authorizeJobRequest(request, {
      write: true,
    })
    const { jobId } = await params
    const body = await request.json()
    if (
      !/^[0-9a-f-]{36}$/i.test(jobId) ||
      !/^[0-9a-f-]{36}$/i.test(body?.paymentOperationId || "")
    )
      return Response.json(
        { error: "Invalid payment job update." },
        { status: 400 }
      )
    if (
      !(await paymentOperationForOwner(body.paymentOperationId, owner, scope))
    )
      return Response.json({ error: "Payment job not found." }, { status: 404 })
    const result = await callJobsWorker({
      action: "attach-payment",
      owner,
      vault,
      jobId,
      paymentOperationId: body.paymentOperationId.toLowerCase(),
    })
    return result.attached
      ? Response.json(
          { attached: true },
          { headers: { "Cache-Control": "no-store, private" } }
        )
      : Response.json({ error: "Payment job not found." }, { status: 404 })
  } catch (error) {
    return jobError(error)
  }
}
