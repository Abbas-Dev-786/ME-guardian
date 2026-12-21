import "server-only"
import { startPairing } from "@/server/mcp/pairing.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The local MCP registers its public signer and gets a pairing code (docs/agent-api.md). Off unless GUARDIAN_MCP_PAIRING=enabled.
export async function POST(request) {
  return runV1(request, startPairing)
}
