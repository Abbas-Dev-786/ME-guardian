import "server-only"
import { ownerDecision } from "@/server/mcp/pairing.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The owner approves or denies a pairing request. Never returns a credential.
export async function POST(request) {
  return runV1(request, ownerDecision)
}
