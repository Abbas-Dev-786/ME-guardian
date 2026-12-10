import "server-only"
import { callWorker } from "./worker-http.mjs"

export async function signPaymentIntent({ operationId, owner }) {
  return callWorker(
    process.env.GUARDIAN_SIGNER_URL,
    process.env.GUARDIAN_SIGNER_AUTH_TOKEN,
    "/sign",
    { operationId, owner },
    30000
  )
}

export async function signerAddress() {
  return callWorker(
    process.env.GUARDIAN_SIGNER_URL,
    process.env.GUARDIAN_SIGNER_AUTH_TOKEN,
    "/sign",
    { operationId: "signer-address" },
    30000
  )
}
