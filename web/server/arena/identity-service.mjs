import { getAddress } from "viem"

// The app's side of the private arena identity Worker, which holds the arena
// issuer key. The app never holds that key.

export class ArenaIdentityError extends Error {
  constructor(message, status) {
    super(message)
    this.name = "ArenaIdentityError"
    this.status = status
  }
}

async function call(env, path, init = {}) {
  const service = env.GUARDIAN_ARENA_IDENTITY
  const token = env.GUARDIAN_ARENA_IDENTITY_SERVICE_TOKEN
  if (!service?.fetch || !/^[A-Za-z0-9_-]{32,256}$/.test(token || ""))
    throw new ArenaIdentityError("Arena identity service unavailable", 503)
  const response = await service.fetch(
    new Request(`https://arena-identity.internal${path}`, {
      ...init,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(20_000),
    })
  )
  const body = await response.json().catch(() => ({}))
  if (response.status === 409)
    throw new ArenaIdentityError(body.error || "Arena claim refused", 409)
  if (!response.ok)
    throw new ArenaIdentityError("Arena identity service unavailable", 503)
  return body
}

// The arena issuer address, checked against the app's public configuration.
export async function arenaIssuerFromService(env) {
  const { issuerAddress } = await call(env, "/issuer")
  if (
    !issuerAddress ||
    !env.GUARDIAN_ARENA_ISSUER_ADDRESS ||
    getAddress(issuerAddress) !== getAddress(env.GUARDIAN_ARENA_ISSUER_ADDRESS)
  )
    throw new ArenaIdentityError("Arena issuer configuration mismatch", 503)
  return getAddress(issuerAddress)
}

export async function arenaClaimFromService(env, input) {
  const result = await call(env, "/claim", {
    method: "POST",
    body: JSON.stringify(input),
  })
  if (
    !result.claim ||
    typeof result.signature !== "string" ||
    getAddress(result.issuerAddress) !==
      getAddress(env.GUARDIAN_ARENA_ISSUER_ADDRESS)
  )
    throw new ArenaIdentityError("Arena identity service unavailable", 503)
  return result
}
