import "server-only"
import { ownerAttempt } from "@/server/mcp/pairing.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The owner's browser looks up a pairing request by its human code. Read only.
export async function GET(request) {
  return runV1(request, ownerAttempt)
}
