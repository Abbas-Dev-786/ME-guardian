import "server-only"
import { revokeForOwner } from "@/server/agents/owner-credentials.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request) {
  return revokeForOwner(request)
}
