import { verifyPaymentReceipt } from "@/server/verification/receipt.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(_request, { params }) {
  const { txHash } = await params
  const evidence = await verifyPaymentReceipt(txHash)
  return Response.json(evidence, {
    status: evidence.status === "invalid" ? 400 : 200,
    headers: { "Cache-Control": "no-store, public" },
  })
}
