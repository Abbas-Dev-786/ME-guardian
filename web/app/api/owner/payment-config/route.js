import "server-only"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { createPublicClient, getAddress, http } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request) {
  let db
  try {
    const config = loadConfig()
    const state = await openOwnerState()
    db = state.db
    const cookie = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
    if (!cookie || request.headers.get("host") !== new URL(config.origin).host)
      return Response.json(
        { error: "Owner session required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    const digest = createHash("sha256").update(cookie[1]).digest("hex")
    const session = await db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .get(digest, Date.now())
    if (
      !session ||
      !state.env.GUARDIAN_EXPECTED_OWNER ||
      getAddress(session.address) !==
        getAddress(state.env.GUARDIAN_EXPECTED_OWNER)
    )
      return Response.json(
        { error: "Owner session required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    const manifest =
      state.env.GUARDIAN_DEPLOYMENT_JSON ||
      (await import("node:fs/promises").then(({ readFile }) =>
        readFile(
          join(state.root, "deployments", `${config.profile}.json`),
          "utf8"
        )
      ))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({
      transport: http(config.rpcUrl, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 12000,
        retryCount: 1,
      }),
    })
    const [owner, asset] = await Promise.all([
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
      }),
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "supportedAsset",
      }),
    ])
    if ((await client.getChainId()) !== config.chainId)
      return Response.json(
        { error: "Configured chain mismatch" },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      )
    if (getAddress(owner) !== getAddress(session.address))
      return Response.json(
        { error: "Current vault owner authorization required" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      )
    let symbol = "Native asset"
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
  } catch {
    return Response.json(
      { error: "Payment configuration unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
