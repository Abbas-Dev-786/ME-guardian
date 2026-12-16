import "server-only"
import { encodeFunctionData, getAddress } from "viem"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { loadConfig } from "@/scripts/lib/config.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Prepares the owner's `revoke(agentId)` transaction for one of this vault's
// mandates. The owner signs and sends it from their own wallet. Revoking never
// touches the vault's funds or the owner's recovery controls.
export async function POST(request) {
  try {
    const config = loadConfig()
    requireOrigin(request, config, { write: true })
    const body = await request.json().catch(() => null)
    if (!/^[1-9][0-9]{0,77}$/.test(body?.agentId || ""))
      throw new AccessError(400, "A mandate ID is required")
    const state = await openOwnerState()
    const access = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    const mandate = await access.client.readContract({
      address: access.deployment.passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [BigInt(body.agentId)],
    })
    if (
      getAddress(mandate.vault) !== access.vault ||
      getAddress(mandate.owner) !== access.owner
    )
      throw new AccessError(404, "Mandate not found for this vault")
    if (mandate.revoked)
      throw new AccessError(409, "Mandate is already revoked")
    await access.client.simulateContract({
      address: access.deployment.passportRegistry,
      abi: passportAbi,
      functionName: "revoke",
      args: [BigInt(body.agentId)],
      account: access.owner,
    })
    return Response.json(
      {
        agentId: body.agentId,
        transaction: {
          chainId: config.chainId,
          to: access.deployment.passportRegistry,
          value: "0x0",
          data: encodeFunctionData({
            abi: passportAbi,
            functionName: "revoke",
            args: [BigInt(body.agentId)],
          }),
        },
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    return accessResponse(error)
  }
}
