import "server-only"
import { getAddress } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { nativeAssetSymbol } from "@/shared/native-asset.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request) {
  let db
  try {
    const config = loadConfig()
    const state = await openOwnerState()
    db = state.db
    requireOrigin(request, config, { write: false })
    const { owner, deployment, client } = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    const asset = await client.readContract({
      address: deployment.vault,
      abi: vaultAbi,
      functionName: "supportedAsset",
    })
    let symbol = nativeAssetSymbol(config.chainId)
    let decimals = 18
    if (asset !== "0x0000000000000000000000000000000000000000") {
      const tokenAbi = [
        {
          type: "function",
          name: "symbol",
          stateMutability: "view",
          inputs: [],
          outputs: [{ type: "string" }],
        },
        {
          type: "function",
          name: "decimals",
          stateMutability: "view",
          inputs: [],
          outputs: [{ type: "uint8" }],
        },
      ]
      ;[symbol, decimals] = await Promise.all([
        client.readContract({
          address: asset,
          abi: tokenAbi,
          functionName: "symbol",
        }),
        client.readContract({
          address: asset,
          abi: tokenAbi,
          functionName: "decimals",
        }),
      ])
    }
    let payee = null
    const payeeId = new URL(request.url).searchParams.get("payeeId")
    if (payeeId) {
      if (!/^0x[0-9a-f]{64}$/i.test(payeeId))
        return Response.json(
          { error: "Invalid payee ID" },
          { status: 400, headers: { "Cache-Control": "no-store" } }
        )
      const record = await client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [payeeId],
      })
      payee = {
        id: payeeId.toLowerCase(),
        payoutAddress: getAddress(record[0]),
        version: record[1].toString(),
        active: record[2],
        proofDigest: record[3],
      }
    }
    return Response.json(
      {
        owner: getAddress(owner),
        chainId: config.chainId,
        vault: deployment.vault,
        asset: getAddress(asset),
        symbol,
        decimals,
        payee,
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    if (error instanceof AccessError) return accessResponse(error)
    return Response.json(
      { error: "Payment configuration unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
