import "server-only"
import { agentConnection } from "@/server/mcp/pairing.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Reports the presented credential's vault, mandate and status. Always on.
export async function GET(request) {
  return runV1(request, agentConnection)
}
