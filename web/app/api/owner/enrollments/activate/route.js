import "server-only"
import { decodeEventLog, decodeFunctionData, getAddress } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  sessionWallet,
} from "@/server/vaults/access.mjs"
import { selectAgent } from "@/server/vaults/agents.mjs"
import { mandatesForAccess } from "@/server/payments/cloudflare-owner-route.mjs"
import {
  MandateConflict,
  requireOnlyActive,
} from "@/server/vaults/mandates.mjs"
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
    if (!(await sessionWallet(request, state.env.GUARDIAN_IDENTITY_DB)))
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
    const access = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request, body.vault),
    })
    const { owner, deployment, client, tenant } = access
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
    // The vault's only active mandate must be this one.
    const { mandates } = await mandatesForAccess(
      state.env.GUARDIAN_IDENTITY_DB,
      config,
      access
    )
    requireOnlyActive(mandates, agentId.toString())
    await selectAgent(
      state.env.GUARDIAN_IDENTITY_DB,
      config.chainId,
      deployment.vault,
      {
        agentId: agentId.toString(),
        signer: getAddress(signer),
        enrolledBlock: Number(receipt.blockNumber),
        label: typeof body.label === "string" ? body.label : null,
      }
    )
    // The legacy vault keeps the owner-wide setting for code that still reads it.
    if (tenant.source === "legacy")
      await saveOwnerAgentId(state, owner, agentId)
    return Response.json(
      { activeAgentId: agentId.toString() },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    if (error instanceof AccessError) return accessResponse(error)
    if (error instanceof MandateConflict)
      return Response.json(
        { error: error.message, activeMandates: error.mandates },
        { status: 409, headers: { "Cache-Control": "no-store" } }
      )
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
