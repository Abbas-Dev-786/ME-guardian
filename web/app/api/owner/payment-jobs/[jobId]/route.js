import {
  authorizeJobRequest,
  callJobsWorker,
  jobError,
} from "@/server/payments/job-route-auth.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request, { params }) {
  try {
    const { owner } = await authorizeJobRequest(request)
    const { jobId } = await params
    if (!/^[0-9a-f-]{36}$/i.test(jobId))
      return Response.json({ error: "Payment job not found." }, { status: 404 })
    const job = await callJobsWorker({ action: "get", owner, jobId })
    return job
      ? Response.json(job, {
          headers: { "Cache-Control": "no-store, private" },
        })
      : Response.json({ error: "Payment job not found." }, { status: 404 })
  } catch (error) {
    return jobError(error)
  }
}

export async function PATCH(request, { params }) {
  try {
    const { owner } = await authorizeJobRequest(request, { write: true })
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
    const result = await callJobsWorker({
      action: "attach-payment",
      owner,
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
