import "server-only"
import { exchangePairing } from "@/server/mcp/pairing.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The local MCP polls for the owner's decision and, once approved, proves it holds the signer key to receive one credential. Off unless GUARDIAN_MCP_PAIRING=enabled.
export async function POST(request) {
  return runV1(request, exchangePairing)
}
