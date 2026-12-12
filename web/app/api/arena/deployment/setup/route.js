import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  getAddress,
  http,
  keccak256,
  stringToHex,
} from "viem"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })

function matchesEvent(receipt, address, eventName, expected) {
  const logs = receipt.logs.flatMap((log) => {
    if (log.address.toLowerCase() !== address.toLowerCase()) return []
    try {
      return [
        decodeEventLog({
          abi: vaultAbi,
          data: log.data,
          topics: log.topics,
          eventName,
        }).args,
      ]
    } catch {
      return []
    }
  })
  return logs.some(expected)
}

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
    const setup = input.setup || {}
    for (const hash of [setup.caps, setup.payee, setup.funding])
      if (!/^0x[0-9a-f]{64}$/i.test(hash || ""))
        return json(
          { error: "All owner setup transactions are required." },
          400
        )

    const db = env.GUARDIAN_IDENTITY_DB
    const row = await db
      .prepare(
        "SELECT deployment_json FROM guardian_arena_deployment WHERE singleton=1"
      )
      .first()
    if (!row) return json({ error: "Arena deployment is not recorded." }, 409)
    const deployment = JSON.parse(row.deployment_json)
    if (!deployment.agentId)
      return json(
        { error: "Register the arena agent before vault setup." },
        409
      )
    if (deployment.status === "ready-for-bounded-live-acceptance")
      return json({ deployment })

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
    const [
      capsReceipt,
      capsTx,
      payeeReceipt,
      payeeTx,
      fundingReceipt,
      fundingTx,
    ] = await Promise.all(
      [setup.caps, setup.payee, setup.funding].flatMap((hash) => [
        client.getTransactionReceipt({ hash }),
        client.getTransaction({ hash }),
      ])
    )
    const vault = getAddress(deployment.vault)
    const receiptTxPairs = [
      [capsReceipt, capsTx],
      [payeeReceipt, payeeTx],
      [fundingReceipt, fundingTx],
    ]
    for (const [receipt, transaction] of receiptTxPairs) {
      const block = await client.getBlock({ blockNumber: receipt.blockNumber })
      if (
        receipt.status !== "success" ||
        getAddress(receipt.from) !== owner ||
        getAddress(transaction.from) !== owner ||
        getAddress(transaction.to) !== vault ||
        block.hash !== receipt.blockHash ||
        transaction.blockHash !== block.hash
      )
        return json(
          { error: "A vault setup receipt is invalid or noncanonical." },
          409
        )
    }
    const latestBlock = await client.getBlockNumber()
    const requiredConfirmations = Math.max(1, Number(env.CONFIRMATIONS) || 1)
    if (
      receiptTxPairs.some(
        ([receipt]) =>
          latestBlock - receipt.blockNumber + 1n < BigInt(requiredConfirmations)
      )
    )
      return json(
        { error: "Wait for canonical ME testnet confirmations." },
        409
      )

    const capsCall = decodeFunctionData({ abi: vaultAbi, data: capsTx.input })
    const payeeCall = decodeFunctionData({ abi: vaultAbi, data: payeeTx.input })
    const fundingCall = decodeFunctionData({
      abi: vaultAbi,
      data: fundingTx.input,
    })
    const payeeBlock = await client.getBlock({
      blockNumber: payeeReceipt.blockNumber,
    })
    const maxPayment = BigInt(env.GUARDIAN_ARENA_MAX_PAYMENT_BASE_UNITS)
    const maxOutflow = BigInt(env.GUARDIAN_ARENA_MAX_OUTFLOW_BASE_UNITS)
    const payeeId = String(env.GUARDIAN_ARENA_PAYEE_ID).toLowerCase()
    const payeeAddress = getAddress(env.GUARDIAN_ARENA_PAYEE_ADDRESS)
    const expectedProof = keccak256(
      stringToHex("Guardian Phase 05 synthetic team-controlled payee")
    )
    if (
      capsCall.functionName !== "setSpendingCaps" ||
      capsCall.args[0] !== maxPayment ||
      capsCall.args[1] !== maxOutflow ||
      payeeCall.functionName !== "approvePayee" ||
      payeeCall.args[0].toLowerCase() !== payeeId ||
      getAddress(payeeCall.args[1]) !== payeeAddress ||
      payeeCall.args[2].toLowerCase() !== expectedProof.toLowerCase() ||
      payeeCall.args[3] !== 0n ||
      payeeCall.args[4] <= payeeBlock.timestamp ||
      fundingCall.functionName !== "depositNative" ||
      BigInt(fundingTx.value) !== maxOutflow
    )
      return json(
        {
          error:
            "Vault setup calldata exceeds or differs from approved limits.",
        },
        409
      )

    if (
      !matchesEvent(
        capsReceipt,
        vault,
        "SpendingCapsChanged",
        (event) =>
          event.perTxCap === maxPayment && event.dailyCap === maxOutflow
      ) ||
      !matchesEvent(
        payeeReceipt,
        vault,
        "PayeeApproved",
        (event) =>
          event.payeeId.toLowerCase() === payeeId &&
          getAddress(event.payout) === payeeAddress &&
          event.version === 1n &&
          event.proofDigest.toLowerCase() === expectedProof.toLowerCase()
      )
    )
      return json(
        { error: "Expected vault setup events were not confirmed." },
        409
      )

    const [caps, daily, payee, balance] = await Promise.all([
      client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "perTxCap",
      }),
      client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "dailyCap",
      }),
      client.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [payeeId],
      }),
      client.getBalance({ address: vault }),
    ])
    if (
      caps !== maxPayment ||
      daily !== maxOutflow ||
      getAddress(payee[0]) !== payeeAddress ||
      payee[1] !== 1n ||
      !payee[2] ||
      payee[3].toLowerCase() !== expectedProof.toLowerCase() ||
      balance < maxOutflow
    )
      return json({ error: "Final vault setup readback failed." }, 409)

    deployment.status = "ready-for-bounded-live-acceptance"
    deployment.setup = {
      transactions: {
        caps: setup.caps.toLowerCase(),
        payee: setup.payee.toLowerCase(),
        funding: setup.funding.toLowerCase(),
      },
      limits: {
        maxPaymentBaseUnits: maxPayment.toString(),
        maxOutflowBaseUnits: maxOutflow.toString(),
      },
      fundedBalanceBaseUnits: balance.toString(),
      payeeId,
      payeeAddress,
      verifiedAt: new Date().toISOString(),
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
      "Arena vault setup verification failed:",
      error instanceof Error ? error.message : "unknown error"
    )
    return json({ error: "Arena vault setup verification failed." }, 400)
  }
}
