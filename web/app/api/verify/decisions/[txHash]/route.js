import { publicRateLimit } from "@/server/public-limit.mjs"
import { verifyPaymentReceipt } from "@/server/verification/receipt.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request, { params }) {
  const limited = await publicRateLimit(request, "verify-ip")
  if (limited) return limited
  const { txHash } = await params
  const evidence = await verifyPaymentReceipt(txHash)
  return Response.json(evidence, {
    status:
      evidence.status === "invalid"
        ? 400
        : evidence.status === "unavailable"
          ? 503
          : 200,
    headers: { "Cache-Control": "no-store" },
  })
}
