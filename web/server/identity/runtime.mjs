import { mkdirSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { createIdentityHandlers } from "./http.mjs"
import { lookupInWorker } from "./worker-client.mjs"
import { createCloudflareIdentityHandlers } from "./cloudflare-http.mjs"
import { lookupThroughIdentityService } from "./cloudflare-lookup.mjs"

let handlers

export async function identityHandlers() {
  if (process.env.GUARDIAN_RUNTIME === "cloudflare") {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare")
    const { env } = await getCloudflareContext({ async: true })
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
  if (handlers) return handlers
  const config = loadConfig()
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  const statePath =
    process.env.GUARDIAN_STATE_PATH ||
    join(root, ".guardian", "identity.sqlite")
  if (!isAbsolute(statePath))
    throw new Error("GUARDIAN_STATE_PATH must be absolute")
  mkdirSync(dirname(statePath), { recursive: true })
  const db = new DatabaseSync(statePath)
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;")
  handlers = createIdentityHandlers(db, {
    origin: config.origin,
    chainId: config.chainId,
    network: config.identityNetwork,
    layer: config.identityLayer,
    associationLookup: (input) => lookupInWorker(root, input),
  })
  return handlers
}
