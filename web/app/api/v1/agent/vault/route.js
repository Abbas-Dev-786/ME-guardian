import "server-only"
import { vaultSummary } from "@/server/agents/vault-summary.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Balance, caps, today's spending and the active mandate of this agent's vault.
export async function GET(request) {
  return runV1(request, vaultSummary)
}
