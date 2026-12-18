import {
  ArenaClaimRefusal,
  arenaChainClient,
  arenaIssuerAddress,
  signArenaClaim,
} from "../server/arena/claim-issuer.mjs"
import { authorizedPaymentWorkerRequest } from "./payment-worker-auth.mjs"

// Private Worker that holds the arena issuer key. It has no public route; the
// app reaches it through the GUARDIAN_ARENA_IDENTITY service binding.
//
//   GET  /issuer  { issuerAddress }   the address this Worker signs with
//   POST /claim   signs one arena enrollment claim (see claim-issuer.mjs)
const noStore = { "Cache-Control": "no-store" }

export function createArenaIdentityWorker({
  clientFor = arenaChainClient,
} = {}) {
  return {
    async fetch(request, env) {
      if (
        !authorizedPaymentWorkerRequest(
          request,
          env.GUARDIAN_ARENA_IDENTITY_SERVICE_TOKEN
        )
      )
        return Response.json({ error: "Unauthorized" }, { status: 401 })
      const { pathname } = new URL(request.url)
      try {
        if (request.method === "GET" && pathname === "/issuer")
          return Response.json(
            { issuerAddress: arenaIssuerAddress(env) },
            { headers: noStore }
          )
        if (request.method === "POST" && pathname === "/claim") {
          const input = await request.json()
          return Response.json(
            await signArenaClaim({ env, input, client: clientFor(env) }),
            { headers: noStore }
          )
        }
        return Response.json({ error: "Not found" }, { status: 404 })
      } catch (error) {
        if (error instanceof ArenaClaimRefusal)
          return Response.json(
            { error: error.message },
            { status: 409, headers: noStore }
          )
        console.error(
          "Arena identity failed:",
          error instanceof Error ? error.message : "unknown error"
        )
        return Response.json(
          { error: "Arena identity is unavailable" },
          { status: 503, headers: noStore }
        )
      }
    },
  }
}

export default createArenaIdentityWorker()
