import { lookupMeAssociation } from "../server/identity/me-lookup.mjs"
import {
  ClaimRefusal,
  signOwnerClaim,
} from "../server/identity/claim-signer.mjs"
import { authorizedPaymentWorkerRequest } from "./payment-worker-auth.mjs"
// The ME ID lookup. It runs in the Worker; a local host passes its own.
export async function hostedLookup(env, { address, network, layer }) {
  if (network !== "testnet" || layer !== "hub")
    throw new Error("Invalid identity configuration")
  const hub = new URL(env.ME_HUB_REST_URL)
  if (
    hub.protocol !== "https:" ||
    hub.username ||
    hub.password ||
    hub.search ||
    hub.hash
  )
    throw new Error("Invalid testnet Hub REST endpoint")
  const { MetaEarthSDK, IdentityApi, HttpError } =
    await import("meta-earth-js-sdk")
  const sdk = new MetaEarthSDK({ config: { network } })
  await sdk.initialize()
  // Keep the SDK's identity parsing and documented missing-record handling.
  // Its default transport reads non-JSON error bodies twice under workerd.
  const identity = new IdentityApi({
    async get(path, { params }) {
      const url = new URL(hub.href.replace(/\/$/, "") + path)
      url.search = new URLSearchParams(params).toString()
      const response = await fetch(url, {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
        signal: AbortSignal.timeout(9000),
        redirect: "manual",
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data)
        throw new HttpError(
          "ME Hub HTTP " + response.status,
          response.status,
          response.statusText,
          data
        )
      return { data }
    },
  })
  const result = await lookupMeAssociation({
    sdk: { wallet: sdk.wallet, identity },
    address,
    network,
    layer,
    onError: (error) =>
      console.error(
        "Identity lookup error",
        error?.name || "unknown",
        Number.isInteger(error?.status) ? error.status : "no-status",
        String(error?.message || "unknown")
          .replace(/https?:\/\/\S+/gi, "[url]")
          .replace(/me1[a-z0-9]+/gi, "[address]")
          .replace(/0x[0-9a-f]+/gi, "[hex]")
          .slice(0, 160)
      ),
  })
  return result
}
// This worker is intended only for a private service binding. `/claim` signs an
// identity claim and is the only code path that holds the issuer key; every
// other path is the ME ID lookup.
export function createIdentityWorker({ lookup = hostedLookup } = {}) {
  return {
    async fetch(request, env) {
      if (
        !authorizedPaymentWorkerRequest(
          request,
          env.GUARDIAN_IDENTITY_SERVICE_TOKEN
        )
      )
        return Response.json({ error: "Unauthorized" }, { status: 401 })
      try {
        if (request.method !== "POST")
          return new Response(null, { status: 405 })
        const input = await request.json()
        if (new URL(request.url).pathname === "/claim") {
          try {
            return Response.json(
              await signOwnerClaim({
                env,
                input,
                lookup: (query) => lookup(env, query),
              }),
              { headers: { "Cache-Control": "no-store" } }
            )
          } catch (error) {
            if (error instanceof ClaimRefusal)
              return Response.json(
                { error: error.message },
                { status: 403, headers: { "Cache-Control": "no-store" } }
              )
            throw error
          }
        }
        const { address, network, layer } = input
        const result = await lookup(env, { address, network, layer })
        return Response.json(result, {
          headers: { "Cache-Control": "no-store" },
        })
      } catch {
        return Response.json({ status: "unavailable" }, { status: 503 })
      }
    },
  }
}

export default createIdentityWorker()
