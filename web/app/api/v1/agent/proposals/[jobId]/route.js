import "server-only"
import { getProposal } from "@/server/agents/v1.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// One proposal job this agent created.
export async function GET(request, { params }) {
  const { jobId } = await params
  return runV1(request, getProposal, jobId)
}
