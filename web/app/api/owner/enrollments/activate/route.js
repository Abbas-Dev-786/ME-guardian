import "server-only"
import { createHash } from "node:crypto"
import { join } from "node:path"
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  getAddress,
  http,
} from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { openOwnerState, saveOwnerAgentId } from "@/server/owner-state.mjs"
import { assertActiveOwnerMandate } from "@/server/owner-mandate-activation.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request) {
  let db
  try {
    const config = loadConfig()
    if (
      request.headers.get("origin") !== config.origin ||
      request.headers.get("host") !== new URL(config.origin).host
    )
      return Response.json(
        { error: "Origin rejected" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      )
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
    const session = await db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .get(createHash("sha256").update(cookie[1]).digest("hex"), Date.now())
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
    const body = await request.json()
    if (
      !/^0x[0-9a-f]{64}$/i.test(body?.transactionHash || "") ||
      !/^\d{1,78}$/.test(body?.agentId || "")
    )
      return Response.json(
        { error: "Confirmed enrollment transaction and agent ID are required" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      )
    const owner = getAddress(session.address)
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
        timeout: 15000,
        retryCount: 1,
      }),
    })
    if (
      getAddress(
        await client.readContract({
          address: deployment.vault,
          abi: vaultAbi,
          functionName: "owner",
        })
      ) !== owner
    )
      return Response.json(
        { error: "Current vault owner authorization required" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      )
    const hash = body.transactionHash
    const [transaction, receipt] = await Promise.all([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
    ])
    if (
      receipt.status !== "success" ||
      transaction.to?.toLowerCase() !==
        deployment.passportRegistry.toLowerCase() ||
      transaction.from.toLowerCase() !== owner.toLowerCase()
    )
      throw new Error("Enrollment transaction binding failed")
    const decoded = decodeFunctionData({
      abi: passportAbi,
      data: transaction.input,
    })
    if (decoded.functionName !== "enroll" || BigInt(body.agentId) <= 0n)
      throw new Error("Enrollment input is invalid")
    const [vault, signer] = decoded.args
    if (getAddress(vault) !== deployment.vault)
      throw new Error("Enrollment vault mismatch")
    const agentId = BigInt(body.agentId)
    const registration = receipt.logs
      .flatMap((log) => {
        if (
          log.address.toLowerCase() !==
          deployment.passportRegistry.toLowerCase()
        )
          return []
        try {
          return [
            decodeEventLog({
              abi: passportAbi,
              data: log.data,
              topics: log.topics,
              eventName: "AgentRegistered",
            }).args,
          ]
        } catch {
          return []
        }
      })
      .find((event) => BigInt(event.agentId) === agentId)
    if (
      !registration ||
      getAddress(registration.owner) !== owner ||
      getAddress(registration.vault) !== deployment.vault ||
      getAddress(registration.signer) !== getAddress(signer)
    )
      throw new Error(
        "Registration event does not match this owner and mandate"
      )
    const [block, latestBlock, actualChainId] = await Promise.all([
      client.getBlock({ blockNumber: receipt.blockNumber }),
      client.getBlock({ blockTag: "latest" }),
      client.getChainId(),
    ])
    if (
      block.hash !== receipt.blockHash ||
      latestBlock.number === null ||
      !latestBlock.hash ||
      latestBlock.number - receipt.blockNumber + 1n <
        BigInt(config.confirmations)
    )
      throw new Error("Enrollment is not canonical and sufficiently confirmed")
    const mandate = await client.readContract({
      address: deployment.passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [agentId],
      blockNumber: latestBlock.number,
    })
    assertActiveOwnerMandate({
      actualChainId,
      expectedChainId: config.chainId,
      owner,
      vault: deployment.vault,
      signer,
      timestamp: latestBlock.timestamp,
      mandate,
    })
    const currentBlock = await client.getBlock({
      blockNumber: latestBlock.number,
    })
    if (currentBlock.hash !== latestBlock.hash)
      throw new Error("Chain reorganized during mandate activation")
    await saveOwnerAgentId(state, owner, agentId)
    return Response.json(
      { activeAgentId: agentId.toString() },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch {
    return Response.json(
      {
        error:
          "Could not activate the confirmed enrollment. Refresh its receipt and try again.",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
