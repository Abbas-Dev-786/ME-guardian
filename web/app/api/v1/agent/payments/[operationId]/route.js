import "server-only"
import { paymentStatus } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Status of one of this agent's payments, reconciled with the chain.
export async function GET(request, { params }) {
  const { operationId } = await params
  return runV1(request, paymentStatus, operationId)
}
