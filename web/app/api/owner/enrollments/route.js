import "server-only"
import { decodeEventLog, decodeFunctionData, getAddress } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { claimDigest } from "@/shared/typed-data.mjs"
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request) {
  let db
  try {
    const config = loadConfig()
    const state = await openOwnerState()
    db = state.db
    requireOrigin(request, config, { write: false })
    const transactionHash = new URL(request.url).searchParams.get("txHash")
    if (!/^0x[0-9a-f]{64}$/i.test(transactionHash || ""))
      return Response.json(
        { error: "A transaction hash is required" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      )
    const { owner, deployment, client } = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    let transaction
    let receipt
    try {
      ;[transaction, receipt] = await Promise.all([
        client.getTransaction({ hash: transactionHash }),
        client.getTransactionReceipt({ hash: transactionHash }),
      ])
    } catch {
      return Response.json(
        { status: "pending", transactionHash },
        { headers: { "Cache-Control": "no-store, private" } }
      )
    }
    const [block, latest] = await Promise.all([
      client.getBlock({ blockNumber: receipt.blockNumber }),
      client.getBlockNumber(),
    ])
    if (block.hash !== receipt.blockHash)
      return Response.json(
        { status: "orphaned", transactionHash },
        { headers: { "Cache-Control": "no-store, private" } }
      )
    const confirmations = latest - receipt.blockNumber + 1n
    if (confirmations < BigInt(config.confirmations))
      return Response.json(
        {
          status: "confirming",
          transactionHash,
          confirmations: confirmations.toString(),
          requiredConfirmations: config.confirmations,
        },
        { headers: { "Cache-Control": "no-store, private" } }
      )
    if (
      receipt.status !== "success" ||
      transaction.to?.toLowerCase() !==
        deployment.passportRegistry.toLowerCase() ||
      transaction.from.toLowerCase() !== owner.toLowerCase()
    )
      throw new Error("Enrollment transaction binding is invalid")
    const call = decodeFunctionData({
      abi: passportAbi,
      data: transaction.input,
    })
    if (call.functionName !== "enroll")
      throw new Error("Transaction is not an enrollment")
    const [vault, signer, , , claim] = call.args
    if (getAddress(vault) !== deployment.vault)
      throw new Error("Enrollment vault mismatch")
    const registered = receipt.logs.flatMap((log) => {
      if (
        log.address.toLowerCase() !== deployment.passportRegistry.toLowerCase()
      )
        return []
      try {
        const event = decodeEventLog({
          abi: passportAbi,
          data: log.data,
          topics: log.topics,
          eventName: "AgentRegistered",
        })
        return [event.args]
      } catch {
        return []
      }
    })
    if (registered.length !== 1)
      throw new Error("Expected one AgentRegistered event")
    const agentId = BigInt(registered[0].agentId)
    if (
      getAddress(registered[0].owner) !== owner ||
      getAddress(registered[0].vault) !== deployment.vault ||
      getAddress(registered[0].signer) !== getAddress(signer)
    )
      throw new Error("Enrollment event does not match the signed transaction")
    const mandate = await client.readContract({
      address: deployment.passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [agentId],
      blockNumber: receipt.blockNumber,
    })
    const expectedClaim = claimDigest(
      config.chainId,
      deployment.identityRegistry,
      claim
    )
    if (
      getAddress(mandate.owner) !== owner ||
      getAddress(mandate.vault) !== deployment.vault ||
      getAddress(mandate.signer) !== getAddress(signer) ||
      mandate.claimHash.toLowerCase() !== expectedClaim.toLowerCase() ||
      mandate.revoked
    )
      throw new Error(
        "Confirmed mandate readback does not match the owner-approved enrollment"
      )
    const currentBlock = await client.getBlock({
      blockNumber: receipt.blockNumber,
    })
    if (currentBlock.hash !== receipt.blockHash)
      throw new Error("Enrollment receipt was reorganized during readback")
    return Response.json(
      {
        status: "confirmed",
        agentId: agentId.toString(),
        owner,
        vault: deployment.vault,
        signer: getAddress(signer),
        claimHash: expectedClaim,
        mandateExpiresAt: mandate.expiresAt.toString(),
        transactionHash,
        blockNumber: receipt.blockNumber.toString(),
        blockHash: receipt.blockHash,
        confirmations: confirmations.toString(),
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    if (error instanceof AccessError) return accessResponse(error)
    return Response.json(
      {
        status: "unavailable",
        error: "Enrollment receipt or mandate readback is unavailable.",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
