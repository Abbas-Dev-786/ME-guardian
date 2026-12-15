import { loadConfig } from "../../scripts/lib/config.mjs"
import { createCloudflareIdentityHandlers } from "./cloudflare-http.mjs"
import { lookupThroughIdentityService } from "./cloudflare-lookup.mjs"
import { runtimeEnv } from "../runtime-env.mjs"

export async function identityHandlers() {
  const env = await runtimeEnv()
  if (!env.GUARDIAN_IDENTITY_DB)
    throw new Error("Identity database unavailable")
  const config = loadConfig()
  return createCloudflareIdentityHandlers(env.GUARDIAN_IDENTITY_DB, {
    origin: config.origin,
    chainId: config.chainId,
    network: config.identityNetwork,
    layer: config.identityLayer,
    associationLookup: env.GUARDIAN_ME_IDENTITY
      ? (input) =>
          lookupThroughIdentityService(
            env.GUARDIAN_ME_IDENTITY,
            input,
            env.GUARDIAN_IDENTITY_SERVICE_TOKEN
          )
      : undefined,
  })
}
