import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { runtimeEnv } from "@/server/runtime-env.mjs"
import { platformFromEnvironment } from "@/server/vaults/platform.mjs"
import { currentBuildSet } from "@/shared/vault-builds.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Public: the factory new vaults are created through. It is the set whose
// factory deploys the vault build this page ships; older sets keep serving
// their existing vaults but take no new ones. The owner page checks the
// creation code against `vaultCreationCodeHash` before sending it.
export async function GET() {
  try {
    const config = loadConfig()
    const env = { ...process.env, ...(await runtimeEnv()) }
    const platform = platformFromEnvironment(env, config.chainId)
    const set = currentBuildSet(platform)
    if (!set)
      return Response.json(
        { error: "Vault creation is not available on this deployment" },
        { status: 404 }
      )
    return Response.json(
      {
        chainId: config.chainId,
        registrySet: set.id,
        factory: set.factory.address,
        vaultCreationCodeHash: set.factory.vaultCreationCodeHash,
        passportRegistry: set.passportRegistry,
        // v1 vaults hold the native asset only.
        asset: "0x0000000000000000000000000000000000000000",
      },
      { headers: { "Cache-Control": "public, max-age=60" } }
    )
  } catch {
    return Response.json(
      { error: "Factory information unavailable" },
      { status: 503 }
    )
  }
}
