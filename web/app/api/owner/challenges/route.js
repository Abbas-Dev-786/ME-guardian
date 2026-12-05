import { identityHandlers } from "@/server/identity/runtime.mjs"
import { checkChain, loadConfig } from "@/scripts/lib/config.mjs"

export const runtime = "nodejs"

export async function GET() {
  try {
    const config = loadConfig()
    await checkChain(config)
    let rpc
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        rpc = await fetch(config.rpcUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_getBlockByNumber",
            params: ["latest", false],
          }),
          cache: "no-store",
          signal: AbortSignal.timeout(20000),
        })
        if (rpc.ok) break
      } catch {
        if (attempt === 2) throw new Error("RPC unavailable")
      }
    }
    if (!rpc.ok) throw new Error("RPC unavailable")
    const { result } = await rpc.json()
    if (
      !/^0x[0-9a-f]+$/i.test(result?.number) ||
      !/^0x[0-9a-f]{64}$/i.test(result?.hash)
    ) {
      throw new Error("Invalid chain checkpoint")
    }
    return Response.json(
      {
        origin: config.origin,
        chainId: config.chainId,
        confirmations: config.confirmations,
        checkpoint: { number: result.number, hash: result.hash },
      },
      { headers: { "Cache-Control": "no-store" } }
    )
  } catch {
    return Response.json(
      { error: "ME Hub checkpoint unavailable" },
      { status: 503 }
    )
  }
}

export async function POST(request) {
  try {
    return await (await identityHandlers()).challenge(request)
  } catch {
    return Response.json(
      { error: "Identity service unavailable" },
      { status: 503 }
    )
  }
}
