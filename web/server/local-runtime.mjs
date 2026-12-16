import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createGatewayD1 } from "./d1/gateway-client.mjs"

// Local stand-in for the Cloudflare bindings the hosted code expects. The app
// runs the same code locally as on Cloudflare: D1 goes through the local D1
// gateway, and each service binding forwards to a loopback host process that
// wraps the Worker's own fetch handler. The Workers keep checking their own
// bearer tokens, so nothing about authorization is emulated away.

export function loopbackService(baseUrl) {
  const base = new URL(baseUrl)
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1")
    throw new Error("Local service URL must be loopback HTTP")
  return {
    async fetch(input, init) {
      const request =
        input instanceof Request ? input : new Request(input, init)
      const source = new URL(request.url)
      const target = new URL(source.pathname + source.search, base)
      const hasBody = request.method !== "GET" && request.method !== "HEAD"
      return fetch(target, {
        method: request.method,
        headers: request.headers,
        body: hasBody ? await request.arrayBuffer() : undefined,
        signal: request.signal,
        redirect: "manual",
      })
    },
  }
}

// Constant-time comparison of two secret strings of any length.
function sameSecret(candidate, expected) {
  const digest = (value) => createHash("sha256").update(String(value)).digest()
  return (
    typeof candidate === "string" &&
    timingSafeEqual(digest(candidate), digest(expected))
  )
}

function service(source, urlName, defaultUrl) {
  return loopbackService(source[urlName] || defaultUrl)
}

// Builds the environment object the hosted code reads from `env`. Only the
// identity database token is used here: the jobs database token belongs to the
// jobs host alone.
export function createLocalRuntimeEnv(
  source = process.env,
  { identityLookup } = {}
) {
  const env = { ...source }
  // Claims are signed by the identity role, never by the app (Phase 2).
  delete env.GUARDIAN_ISSUER_PRIVATE_KEY
  env.GUARDIAN_IDENTITY_DB = createGatewayD1({
    url: source.GUARDIAN_D1_URL || "http://127.0.0.1:4320",
    token: source.GUARDIAN_D1_IDENTITY_TOKEN,
    database: "identity",
  })
  env.GUARDIAN_SIGNER = service(
    source,
    "GUARDIAN_SIGNER_URL",
    "http://127.0.0.1:4311"
  )
  env.GUARDIAN_RELAYER = service(
    source,
    "GUARDIAN_RELAYER_URL",
    "http://127.0.0.1:4312"
  )
  env.GUARDIAN_JOBS = service(
    source,
    "GUARDIAN_JOBS_URL",
    "http://127.0.0.1:4313"
  )
  env.GUARDIAN_SIGNER_SERVICE_TOKEN ||= source.GUARDIAN_SIGNER_AUTH_TOKEN
  env.GUARDIAN_RELAYER_SERVICE_TOKEN ||= source.GUARDIAN_RELAYER_AUTH_TOKEN
  env.GUARDIAN_JOBS_SERVICE_TOKEN ||= source.GUARDIAN_JOBS_AUTH_TOKEN
  if (source.GUARDIAN_IDENTITY_AUTH_TOKEN) {
    // The identity role (`npm run guardian:identity`) holds the issuer key and
    // signs claims. The web app only holds the token that lets it ask.
    env.GUARDIAN_IDENTITY_SERVICE_TOKEN = source.GUARDIAN_IDENTITY_AUTH_TOKEN
    env.GUARDIAN_ME_IDENTITY = service(
      source,
      "GUARDIAN_IDENTITY_URL",
      "http://127.0.0.1:4314"
    )
  } else if (identityLookup) {
    // The ME ID lookup runs in-process, so its token only has to satisfy the
    // shape check that the hosted caller applies.
    const token = randomBytes(32).toString("base64url")
    env.GUARDIAN_IDENTITY_SERVICE_TOKEN = token
    env.GUARDIAN_ME_IDENTITY = {
      async fetch(request) {
        if (
          !sameSecret(request.headers.get("authorization"), `Bearer ${token}`)
        )
          return Response.json({ error: "Unauthorized" }, { status: 401 })
        return Response.json(await identityLookup(await request.json()))
      },
    }
  }
  return env
}
