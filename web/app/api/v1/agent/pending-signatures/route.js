import "server-only"
import { pendingSignatures } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Payments that wait for this agent's signature, such as ones the owner
// prepared in the owner console (docs/agent-api.md).
export async function GET(request) {
  return runV1(request, pendingSignatures)
}
