import "server-only"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { createPublicClient, decodeEventLog, decodeFunctionData, getAddress, http } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { setActiveAgentId } from "@/server/owner-settings.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request) {
  let db
  try {
    const config = loadConfig()
    if (request.headers.get("origin") !== config.origin || request.headers.get("host") !== new URL(config.origin).host)
      return Response.json({ error: "Origin rejected" }, { status: 403, headers: { "Cache-Control": "no-store" } })
    const cwd = process.cwd()
    const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
    const statePath = process.env.GUARDIAN_STATE_PATH || resolve(root, ".guardian", "identity.sqlite")
    mkdirSync(dirname(statePath), { recursive: true })
    db = new DatabaseSync(statePath)
    const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
    if (!cookie || request.headers.get("host") !== new URL(config.origin).host)
      return Response.json({ error: "Owner session required" }, { status: 401, headers: { "Cache-Control": "no-store" } })
    const session = db.prepare("SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?").get(createHash("sha256").update(cookie[1]).digest("hex"), Date.now())
    if (!session || !process.env.GUARDIAN_EXPECTED_OWNER || getAddress(session.address) !== getAddress(process.env.GUARDIAN_EXPECTED_OWNER))
      return Response.json({ error: "Owner session required" }, { status: 401, headers: { "Cache-Control": "no-store" } })
    const body = await request.json()
    if (!/^0x[0-9a-f]{64}$/i.test(body?.transactionHash || "") || !/^\d{1,78}$/.test(body?.agentId || ""))
      return Response.json({ error: "Confirmed enrollment transaction and agent ID are required" }, { status: 400, headers: { "Cache-Control": "no-store" } })
    const owner = getAddress(session.address)
    const manifest = process.env.GUARDIAN_DEPLOYMENT_JSON || await import("node:fs/promises").then(({ readFile }) => readFile(join(root, "deployments", `${config.profile}.json`), "utf8"))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({ transport: http(config.rpcUrl, { timeout: 15000, retryCount: 1 }) })
    if (getAddress(await client.readContract({ address: deployment.vault, abi: vaultAbi, functionName: "owner" })) !== owner)
      return Response.json({ error: "Current vault owner authorization required" }, { status: 403, headers: { "Cache-Control": "no-store" } })
    const hash = body.transactionHash
    const [transaction, receipt] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })])
    if (receipt.status !== "success" || transaction.to?.toLowerCase() !== deployment.passportRegistry.toLowerCase() || transaction.from.toLowerCase() !== owner.toLowerCase())
      throw new Error("Enrollment transaction binding failed")
    const decoded = decodeFunctionData({ abi: passportAbi, data: transaction.input })
    if (decoded.functionName !== "enroll" || BigInt(body.agentId) <= 0n) throw new Error("Enrollment input is invalid")
    const [vault, signer] = decoded.args
    if (getAddress(vault) !== deployment.vault) throw new Error("Enrollment vault mismatch")
    const agentId = BigInt(body.agentId)
    const registration = receipt.logs.flatMap((log) => {
      if (log.address.toLowerCase() !== deployment.passportRegistry.toLowerCase()) return []
      try { return [decodeEventLog({ abi: passportAbi, data: log.data, topics: log.topics, eventName: "AgentRegistered" }).args] } catch { return [] }
    }).find((event) => BigInt(event.agentId) === agentId)
    if (!registration || getAddress(registration.owner) !== owner || getAddress(registration.vault) !== deployment.vault || getAddress(registration.signer) !== getAddress(signer))
      throw new Error("Registration event does not match this owner and mandate")
    const [block, latest, mandate] = await Promise.all([
      client.getBlock({ blockNumber: receipt.blockNumber }),
      client.getBlockNumber(),
      client.readContract({ address: deployment.passportRegistry, abi: passportAbi, functionName: "getMandate", args: [agentId] }),
    ])
    if (block.hash !== receipt.blockHash || latest - receipt.blockNumber + 1n < BigInt(config.confirmations))
      throw new Error("Enrollment is not canonical and sufficiently confirmed")
    if (getAddress(mandate.owner) !== owner || getAddress(mandate.vault) !== deployment.vault || getAddress(mandate.signer) !== getAddress(signer) || mandate.revoked)
      throw new Error("Confirmed mandate is not active for this owner")
    setActiveAgentId(db, owner, agentId)
    return Response.json({ activeAgentId: agentId.toString() }, { headers: { "Cache-Control": "no-store, private" } })
  } catch {
    return Response.json({ error: "Could not activate the confirmed enrollment. Refresh its receipt and try again." }, { status: 400, headers: { "Cache-Control": "no-store" } })
  } finally {
    db?.close()
  }
}
