import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import {
  accessResponse,
  listWalletVaults,
  requireOrigin,
} from "@/server/vaults/access.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The vaults the signed-in wallet owns. It never lists another wallet's vaults.
export async function GET(request) {
  try {
    const config = loadConfig()
    requireOrigin(request, config, { write: false })
    const state = await openOwnerState()
    const result = await listWalletVaults({ request, state, config })
    return Response.json(result, {
      headers: { "Cache-Control": "no-store, private" },
    })
  } catch (error) {
    return accessResponse(error)
  }
}
