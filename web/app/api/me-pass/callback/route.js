import "server-only"
import { mePassCallback } from "@/server/me-pass/attempts.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The provider calls this server to server with the outcome. No cookie. Creates no session, pairing decision, credential or transaction.
export async function GET(request) {
  return runV1(request, mePassCallback)
}
