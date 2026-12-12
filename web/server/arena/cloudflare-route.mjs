import "server-only"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { createCloudflareArenaHandlers } from "./cloudflare.mjs"

export async function cloudflareArenaHandlers() {
  const { env } = await getCloudflareContext({ async: true })
  if (!env.GUARDIAN_IDENTITY_DB) throw new Error("Arena database unavailable")
  const settings = { ...process.env, ...env }
  const config = loadConfig(settings)
  return createCloudflareArenaHandlers({
    env,
    origin: config.origin,
  })
}
