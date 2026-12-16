import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { runtimeEnv } from "@/server/runtime-env.mjs"
import { platformFromEnvironment } from "@/server/vaults/platform.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Public: the factory new vaults are created through. The owner page checks
// the creation code against `vaultCreationCodeHash` before sending it.
export async function GET() {
  try {
    const config = loadConfig()
    const env = { ...process.env, ...(await runtimeEnv()) }
    const platform = platformFromEnvironment(env, config.chainId)
    const set = platform.registrySets[0]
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
