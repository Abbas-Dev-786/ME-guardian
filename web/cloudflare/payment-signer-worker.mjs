import { signPersistedOperation } from "../server/payments/cloudflare-signer.mjs"
import { authorizedPaymentWorkerRequest } from "./payment-worker-auth.mjs"

const worker = {
  async fetch(request, env) {
    if (
      !authorizedPaymentWorkerRequest(
        request,
        env.GUARDIAN_SIGNER_SERVICE_TOKEN
      )
    )
      return Response.json({ error: "Unauthorized" }, { status: 401 })
    const url = new URL(request.url)
    try {
      if (
        ["GET", "POST"].includes(request.method) &&
        url.pathname === "/address"
      )
        return Response.json(
          await signPersistedOperation(env, { operationId: "signer-address" })
        )
      if (request.method !== "POST" || url.pathname !== "/sign")
        return new Response("Not found", { status: 404 })
      const text = await request.text()
      if (text.length > 1024)
        return new Response("Request too large", { status: 413 })
      const input = JSON.parse(text)
      return Response.json(await signPersistedOperation(env, input))
    } catch {
      return Response.json({ error: "Signing request failed" }, { status: 400 })
    }
  },
}

export default worker
