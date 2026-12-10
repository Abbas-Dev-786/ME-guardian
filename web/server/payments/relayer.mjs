import "server-only"
import { callWorker } from "./worker-http.mjs"

export async function relayPaymentIntent({ operationId, owner }) {
  return callWorker(
    process.env.GUARDIAN_RELAYER_URL,
    process.env.GUARDIAN_RELAYER_AUTH_TOKEN,
    "/relay",
    { operationId, owner },
    45000
  )
}
