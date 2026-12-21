import "server-only"
import { mePassStatus } from "@/server/me-pass/attempts.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The owning browser polls its attempt. Needs the attempt cookie.
export async function POST(request) {
  return runV1(request, mePassStatus)
}
