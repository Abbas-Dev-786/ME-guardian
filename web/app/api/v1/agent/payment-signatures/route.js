import "server-only"
import { paymentSignature } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The agent returns its EIP-712 signature over the intent Guardian prepared.
export async function POST(request) {
  return runV1(request, paymentSignature)
}
