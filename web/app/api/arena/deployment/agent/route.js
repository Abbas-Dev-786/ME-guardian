import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  getAddress,
  http,
} from "viem"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { claimDigest, ME_ID_PRESENT } from "@/shared/typed-data.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })

export async function POST(request) {
  try {
    const { env } = await getCloudflareContext({ async: true })
    if (!env.GUARDIAN_IDENTITY_DB || Number(env.EXPECTED_EVM_CHAIN_ID) !== 400)
      return json({ error: "Arena deployment services are unavailable." }, 503)
    if (
      request.headers.get("origin") !== env.GUARDIAN_ORIGIN ||
      request.headers.get("host") !== new URL(env.GUARDIAN_ORIGIN).host
    )
      return json({ error: "Request origin is not allowed." }, 403)
    const owner = getAddress(env.GUARDIAN_EXPECTED_OWNER)
    const input = await request.json()
    const hash = String(input.transactionHash || "")
    if (!/^0x[0-9a-f]{64}$/i.test(hash))
      return json({ error: "Invalid enrollment transaction hash." }, 400)
    const db = env.GUARDIAN_IDENTITY_DB
    const row = await db
      .prepare(
        "SELECT deployment_json FROM guardian_arena_deployment WHERE singleton=1"
      )
      .first()
    if (!row) return json({ error: "Arena deployment is not recorded." }, 409)
    const deployment = JSON.parse(row.deployment_json)
    if (deployment.agentId)
      return deployment.agentRegistration?.transactionHash?.toLowerCase() ===
        hash.toLowerCase()
        ? json({ deployment })
        : json({ error: "An arena agent is already registered." }, 409)

    const client = createPublicClient({
      transport: http(env.EVM_RPC_URL, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 15_000,
        retryCount: 1,
      }),
    })
    if ((await client.getChainId()) !== 400)
      return json({ error: "Configured ME testnet RPC is unavailable." }, 503)
    const [receipt, transaction] = await Promise.all([
      client.getTransactionReceipt({ hash }),
      client.getTransaction({ hash }),
    ])
    if (
      receipt.status !== "success" ||
      getAddress(receipt.from) !== owner ||
      getAddress(transaction.from) !== owner ||
      getAddress(transaction.to) !== getAddress(deployment.passportRegistry)
    )
      return json(
        { error: "Enrollment receipt does not match the owner." },
        409
      )
    const block = await client.getBlock({ blockNumber: receipt.blockNumber })
    const confirmations = Math.max(1, Number(env.CONFIRMATIONS) || 1)
    const latestBlock = await client.getBlockNumber()
    if (
      block.hash !== receipt.blockHash ||
      transaction.blockHash !== block.hash ||
      latestBlock - receipt.blockNumber + 1n < BigInt(confirmations)
    )
      return json(
        { error: "Wait for canonical ME testnet confirmations." },
        409
      )
    const call = decodeFunctionData({
      abi: passportAbi,
      data: transaction.input,
    })
    if (call.functionName !== "enroll")
      return json({ error: "Transaction is not an agent enrollment." }, 400)
    const [vault, signer, expiresAt, replacesAgentId, claim] = call.args
    if (
      getAddress(vault) !== getAddress(deployment.vault) ||
      getAddress(signer) !== getAddress(deployment.agentSignerAddress) ||
      BigInt(replacesAgentId) !== 0n ||
      claim.owner.toLowerCase() !== owner.toLowerCase() ||
      claim.issuerId.toLowerCase() !== deployment.issuerId.toLowerCase() ||
      claim.claimType.toLowerCase() !== ME_ID_PRESENT.toLowerCase() ||
      claim.epoch !== 1n ||
      BigInt(expiresAt) <= block.timestamp ||
      BigInt(expiresAt) > block.timestamp + 14n * 86400n ||
      claim.checkedAt > claim.issuedAt ||
      claim.issuedAt > block.timestamp ||
      claim.expiresAt <= block.timestamp ||
      claim.expiresAt > claim.checkedAt + 3600n ||
      block.timestamp > claim.checkedAt + 3600n
    )
      return json(
        { error: "Enrollment calldata differs from arena roles." },
        409
      )

    const event = receipt.logs.flatMap((log) => {
      if (
        log.address.toLowerCase() !== deployment.passportRegistry.toLowerCase()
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
    if (event.length !== 1)
      return json(
        { error: "Expected one arena agent registration event." },
        409
      )
    const agentId = BigInt(event[0].agentId)
    const mandate = await client.readContract({
      address: getAddress(deployment.passportRegistry),
      abi: passportAbi,
      functionName: "getMandate",
      args: [agentId],
    })
    if (
      getAddress(event[0].owner) !== owner ||
      getAddress(event[0].vault) !== getAddress(deployment.vault) ||
      getAddress(event[0].signer) !==
        getAddress(deployment.agentSignerAddress) ||
      getAddress(mandate.owner) !== owner ||
      getAddress(mandate.vault) !== getAddress(deployment.vault) ||
      getAddress(mandate.signer) !==
        getAddress(deployment.agentSignerAddress) ||
      mandate.claimHash.toLowerCase() !==
        claimDigest(400, deployment.identityRegistry, claim).toLowerCase() ||
      mandate.revoked
    )
      return json({ error: "Confirmed arena mandate readback failed." }, 409)

    deployment.agentId = agentId.toString()
    deployment.agentRegistration = {
      transactionHash: hash.toLowerCase(),
      blockNumber: receipt.blockNumber.toString(),
      blockHash: receipt.blockHash,
      expiresAt: mandate.expiresAt.toString(),
      claimHash: mandate.claimHash,
      checkedAt: claim.checkedAt.toString(),
    }
    const saved = await db
      .prepare(
        "UPDATE guardian_arena_deployment SET deployment_json=?,updated_at=? WHERE singleton=1 AND deployment_json=?"
      )
      .bind(JSON.stringify(deployment), Date.now(), row.deployment_json)
      .run()
    if (!saved.meta?.changes)
      return json(
        { error: "Arena deployment changed; reload the setup page." },
        409
      )
    return json({ deployment })
  } catch (error) {
    console.error(
      "Arena agent registration verification failed:",
      error instanceof Error ? error.message : "unknown error"
    )
    return json({ error: "Arena agent registration verification failed." }, 400)
  }
}
