import paymentRelayer from "./payment-relayer-worker.mjs"
import { arenaServiceReleaseState } from "./arena-payment-worker-guard.mjs"

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === "/relay") {
      const state = await arenaServiceReleaseState(env)
      if (!state.enabled)
        return Response.json(
          { error: "Arena payment relaying is stopped." },
          { status: 503 }
        )
    }
    return paymentRelayer.fetch(request, env)
  },
}

export default worker
