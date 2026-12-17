import "server-only"
import { rotateForOwner } from "@/server/agents/owner-credentials.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request) {
  return rotateForOwner(request)
}
