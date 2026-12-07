import { createHash } from "node:crypto"
import { resolve, basename, dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { matchesTransaction, walletQueue } from "@/scripts/lib/wallet-queue.mjs"
import { createPublicClient, http } from "viem"

export const runtime = "nodejs"

export async function POST(request) {
  let db
  try {
    const config = loadConfig()
    const local = new URL(config.origin)
    if (
      process.env.GUARDIAN_RUNTIME === "cloudflare" ||
      local.hostname !== "127.0.0.1" ||
      request.headers.get("host") !== local.host ||
      request.headers.get("origin") !== local.origin
    )
      return new Response(null, { status: 403 })
    const cookie = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
    if (!cookie) return new Response(null, { status: 401 })
    const cwd = process.cwd()
    const root = basename(cwd) === "web" ? dirname(cwd) : cwd
    db = new DatabaseSync(
      process.env.GUARDIAN_STATE_PATH ||
        resolve(root, ".guardian/identity.sqlite")
    )
    const session = db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .get(createHash("sha256").update(cookie[1]).digest("hex"), Date.now())
    if (
      !session ||
      session.address.toLowerCase() !==
        process.env.GUARDIAN_EXPECTED_OWNER?.toLowerCase()
    )
      return new Response(null, { status: 403 })
    const queue = walletQueue(db, config.chainId, session.address)
    const { action, id, hash } = await request.json()
    if (action === "pending")
      return Response.json(queue.pending(), {
        headers: { "Cache-Control": "no-store" },
      })
    if (action === "reserve" && queue.reserve(id)) return Response.json(true)
    if (action === "rejected" && queue.rejected(id)) return Response.json(true)
    if (action === "submitted") {
      const row = queue.pending()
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
      queue.submitted(id, hash)
      return Response.json(true)
    }
    return new Response(null, { status: 409 })
  } catch {
    return new Response(null, { status: 400 })
  } finally {
    db?.close()
  }
}
