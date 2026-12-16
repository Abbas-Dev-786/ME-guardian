import "server-only"
import { runtimeEnv } from "../runtime-env.mjs"
import { createPublicClient, http } from "viem"
import { loadConfig } from "../../scripts/lib/config.mjs"
import { requireCurrentVaultBuild } from "../verification/vault-build.mjs"
import { createCloudflareVendorHandlers } from "./cloudflare.mjs"

export async function cloudflareVendorHandlers() {
  const env = await runtimeEnv()
  if (!env.GUARDIAN_IDENTITY_DB) throw new Error("Vendor database unavailable")
  const settings = { ...process.env, ...env }
  const config = loadConfig(settings)
  return createCloudflareVendorHandlers({
    db: env.GUARDIAN_IDENTITY_DB,
    config,
    env: { ...settings, GUARDIAN_IDENTITY_DB: env.GUARDIAN_IDENTITY_DB },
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
