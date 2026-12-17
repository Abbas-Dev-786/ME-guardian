import "server-only"
import { paymentSignature } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Unversioned alias of POST /api/v1/agent/payment-signatures. Since API v1 it
// needs an agent credential, like the versioned route.
export async function POST(request) {
  return runV1(request, paymentSignature)
}
