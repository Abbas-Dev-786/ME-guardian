import "server-only"
import { agentDisconnect } from "@/server/mcp/pairing.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Revokes only the presented credential. Always on.
export async function POST(request) {
  return runV1(request, agentDisconnect)
}
