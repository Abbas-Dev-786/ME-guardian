import "server-only"
import { paymentRequest } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// An agent asks for a payment from its vault (docs/phase5/agent-api.md).
export async function POST(request) {
  return runV1(request, paymentRequest)
}
