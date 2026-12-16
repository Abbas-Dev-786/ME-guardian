import {
  authorizeJobRequest,
  callJobsWorker,
  jobError,
  mergePaymentOperationStatus,
  paymentOperationForOwner,
} from "@/server/payments/job-route-auth.mjs"
import {
  MAX_INVOICE_DOCUMENT_CHARACTERS,
  fitsInvoiceDocumentBudget,
} from "../../../../shared/proposal.mjs"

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
    const proposalInput = input?.proposalInput
    if (
      typeof proposalInput?.documentText === "string" &&
      proposalInput.documentText.length > 0 &&
      !fitsInvoiceDocumentBudget(proposalInput.documentText)
    )
      return response(
        { error: "Invoice text exceeds the safe model request budget." },
        413
      )
    if (
      !input ||
      typeof input.operationId !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(input.operationId) ||
      !proposalInput ||
      Object.keys(proposalInput).some(
        (key) =>
          ![
            "documentText",
            "supplierDisplayId",
            "currencyLabel",
            "decimals",
          ].includes(key)
      ) ||
      typeof proposalInput.documentText !== "string" ||
      proposalInput.documentText.length < 1 ||
      proposalInput.documentText.length > MAX_INVOICE_DOCUMENT_CHARACTERS ||
      typeof proposalInput.supplierDisplayId !== "string" ||
      proposalInput.supplierDisplayId.length < 1 ||
      proposalInput.supplierDisplayId.length > 128 ||
      typeof proposalInput.currencyLabel !== "string" ||
      proposalInput.currencyLabel.length < 1 ||
      proposalInput.currencyLabel.length > 32 ||
      !Number.isInteger(proposalInput.decimals) ||
      proposalInput.decimals < 0 ||
      proposalInput.decimals > 36
    )
      return response({ error: "Invalid payment job input." }, 400)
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
