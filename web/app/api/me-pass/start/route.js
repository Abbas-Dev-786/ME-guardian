import "server-only"
import { startMePass } from "@/server/me-pass/attempts.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The browser starts an optional ME Pass account check. 404 unless fully configured.
export async function POST(request) {
  return runV1(request, startMePass)
}
