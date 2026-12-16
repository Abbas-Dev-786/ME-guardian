import { createHash } from "node:crypto"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { isHostedRuntime, runtimeEnv } from "@/server/runtime-env.mjs"
import { matchesTransaction, walletQueue } from "@/scripts/lib/wallet-queue.mjs"
import { createPublicClient, getAddress, http } from "viem"
import { vaultsOf } from "@/server/vaults/access.mjs"

export const runtime = "nodejs"

export async function POST(request) {
  try {
    const config = loadConfig()
    const local = new URL(config.origin)
    if (
      isHostedRuntime() ||
      local.hostname !== "127.0.0.1" ||
      request.headers.get("host") !== local.host ||
      request.headers.get("origin") !== local.origin
    )
      return new Response(null, { status: 403 })
    const cookie = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
    if (!cookie) return new Response(null, { status: 401 })
    const db = (await runtimeEnv()).GUARDIAN_IDENTITY_DB
    const session = await db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .bind(createHash("sha256").update(cookie[1]).digest("hex"), Date.now())
      .first()
    // The queue is local tooling for one wallet at a time: it serves only a
    // wallet that owns a registered vault, and every row is keyed by that wallet.
    if (
      !session ||
      (await vaultsOf(db, config.chainId, getAddress(session.address)))
        .length === 0
    )
      return new Response(null, { status: 403 })
    const queue = walletQueue(db, config.chainId, session.address)
    const { action, id, hash } = await request.json()
    if (action === "pending")
      return Response.json(await queue.pending(), {
        headers: { "Cache-Control": "no-store" },
      })
    if (action === "reserve" && (await queue.reserve(id)))
      return Response.json(true)
    if (action === "rejected" && (await queue.rejected(id)))
      return Response.json(true)
    if (action === "submitted") {
      const row = await queue.pending()
      if (
        row?.id !== id ||
        row.state !== "reserved" ||
        !/^0x[0-9a-f]{64}$/i.test(hash)
      )
        return new Response(null, { status: 400 })
      const client = createPublicClient({
        transport: http(config.rpcUrl, {
          fetchOptions: {
            headers: {
              accept: "application/json",
              "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
            },
          },
          timeout: 10000,
        }),
      })
      const actual = await client.getTransaction({ hash })
      if (!matchesTransaction(row.transaction, actual))
        return new Response(null, { status: 400 })
      await queue.submitted(id, hash)
      return Response.json(true)
    }
    return new Response(null, { status: 409 })
  } catch {
    return new Response(null, { status: 400 })
  }
}
