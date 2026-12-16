import { relayPersistedOperation } from "../server/payments/cloudflare-relayer.mjs"
import { cancelStuckRelays } from "../server/payments/relayer-cancel.mjs"
import { authorizedPaymentWorkerRequest } from "./payment-worker-auth.mjs"

const worker = {
  async fetch(request, env) {
    if (
      !authorizedPaymentWorkerRequest(
        request,
        env.GUARDIAN_RELAYER_SERVICE_TOKEN
      )
    )
      return Response.json({ error: "Unauthorized" }, { status: 401 })
    const url = new URL(request.url)
    if (request.method === "POST" && url.pathname === "/cancel-stuck") {
      try {
        return Response.json(await cancelStuckRelays(env))
      } catch {
        return Response.json(
          { error: "Cancellation check failed" },
          { status: 503 }
        )
      }
    }
    if (request.method !== "POST" || url.pathname !== "/relay")
      return new Response("Not found", { status: 404 })
    try {
      const text = await request.text()
      if (text.length > 1024)
        return new Response("Request too large", { status: 413 })
      return Response.json(await relayPersistedOperation(env, JSON.parse(text)))
    } catch {
      return Response.json({ error: "Relay request failed" }, { status: 400 })
    }
  },
  // Every minute: cancel relayed payments stuck past their deadline (D4).
  async scheduled(_event, env, context) {
    context.waitUntil(
      cancelStuckRelays(env).catch((error) =>
        console.error("Stuck relay check failed:", error?.name || "unknown")
      )
    )
  },
}

export default worker
