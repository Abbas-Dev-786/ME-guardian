import "server-only"
import { receipt } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"
import { verifyPaymentReceipt } from "@/server/verification/receipt.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The verifier's evidence for a payment from this agent's vault.
export async function GET(request, { params }) {
  const { txHash } = await params
  return runV1(request, receipt, txHash, verifyPaymentReceipt)
}
