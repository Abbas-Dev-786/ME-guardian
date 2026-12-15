import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import {
  postCloudflarePayment,
  getCloudflarePayment,
} from "@/server/payments/cloudflare-owner-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function json(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })
}

export async function POST(request) {
  try {
    return await postCloudflarePayment(
      request,
      await openOwnerState(),
      loadConfig()
    )
  } catch {
    return json({ error: "Payment service unavailable." }, 503)
  }
}

export async function GET(request) {
  try {
    return await getCloudflarePayment(
      request,
      await openOwnerState(),
      loadConfig()
    )
  } catch {
    return json({ error: "Payment service unavailable." }, 503)
  }
}
