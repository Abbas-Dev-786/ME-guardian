import "server-only"
import { createProposal } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// A payment proposal from invoice text, prepared by the owner's model job.
export async function POST(request) {
  return runV1(request, createProposal)
}
