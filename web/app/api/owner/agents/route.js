import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { mandatesForAccess } from "@/server/payments/cloudflare-owner-route.mjs"
import {
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { activeOf } from "@/server/vaults/mandates.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Every mandate enrolled for the session wallet's vault, with its on-chain
// state. More than one active mandate blocks Guardian's signing and relaying.
export async function GET(request) {
  try {
    const config = loadConfig()
    requireOrigin(request, config, { write: false })
    const state = await openOwnerState()
    const access = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    const { mandates, block } = await mandatesForAccess(
      state.env.GUARDIAN_IDENTITY_DB,
      config,
      access
    )
    const active = activeOf(mandates)
    return Response.json(
      {
        vault: access.vault,
        owner: access.owner,
        mandates,
        activeCount: active.length,
        blocked: active.length > 1,
        warning:
          active.length > 1
            ? "More than one mandate is active. Guardian will not sign or submit payments until you revoke all but one. A direct contract request from any active mandate can still pass while it is active."
            : null,
        source: { blockNumber: block.number.toString(), blockHash: block.hash },
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    return accessResponse(error)
  }
}
