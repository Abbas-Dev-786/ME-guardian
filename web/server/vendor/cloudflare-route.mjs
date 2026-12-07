import "server-only"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { createPublicClient, http } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { requireCurrentVaultBuild } from "../verification/vault-build.mjs"
import { createCloudflareVendorHandlers } from "./cloudflare.mjs"

export async function cloudflareVendorHandlers() {
  const { env } = await getCloudflareContext({ async: true })
  if (!env.GUARDIAN_IDENTITY_DB) throw new Error("Vendor database unavailable")
  const settings = { ...process.env, ...env }
  const config = loadConfig(settings)
  return createCloudflareVendorHandlers({
    db: env.GUARDIAN_IDENTITY_DB,
    config,
    expectedOwner: settings.GUARDIAN_EXPECTED_OWNER,
    manifest: settings.GUARDIAN_DEPLOYMENT_JSON,
    client: createPublicClient({
      transport: http(config.rpcUrl, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 15000,
        retryCount: 1,
      }),
      cacheTime: 0,
    }),
    requireCurrentVaultBuild,
  })
}
