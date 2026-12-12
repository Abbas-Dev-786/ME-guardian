import paymentSigner from "./payment-signer-worker.mjs"
import { arenaServiceReleaseState } from "./arena-payment-worker-guard.mjs"

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === "/sign") {
      const state = await arenaServiceReleaseState(env)
      if (!state.enabled)
        return Response.json(
          { error: "Arena payment signing is stopped." },
          { status: 503 }
        )
    }
    return paymentSigner.fetch(request, env)
  },
}

export default worker
