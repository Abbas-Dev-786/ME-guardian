import {
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  recoverTypedDataAddress,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import {
  paymentIntentDigest,
  paymentIntentTypes,
} from "../../shared/typed-data.mjs"
import { paymentOperationContext } from "./cloudflare-worker-context.mjs"
import { gasLimitsFromEnv, reserveTenantGas } from "./tenant-gas.mjs"
import { reserveRelayerNonce, persistRaw } from "./cloudflare-relayer-store.mjs"
import { cancelStuckRelays } from "./relayer-cancel.mjs"
import { requirePaymentsOpen } from "./platform-control.mjs"

function parseIntent(value) {
  const intent = JSON.parse(value)
  for (const key of [
    "agentId",
    "payeeVersion",
    "amount",
    "nonce",
    "deadline",
    "policyVersion",
  ])
    intent[key] = BigInt(intent[key])
  return intent
}

async function allocateAndSign(
  db,
  row,
  relayerAddress,
  pendingNonce,
  latestBlock,
  account,
  transaction,
  vault,
  digest
) {
  const reservation = await reserveRelayerNonce(db, {
    address: relayerAddress,
    owner: row.owner_address,
    operationId: row.operation_id,
    pendingNonce,
  })
  if (!reservation)
    throw new Error("Relayer nonce is reserved by another operation")
  const numericNonce = Number(reservation.nonce)
  if (!Number.isSafeInteger(numericNonce))
    throw new Error("Relayer nonce exceeds safe range")
  const serialized = await account.signTransaction({
    ...transaction,
    nonce: numericNonce,
  })
  const transactionHash = keccak256(serialized).toLowerCase()
  const saved = await persistRaw(db, reservation, {
    raw: serialized,
    hash: transactionHash,
    vault,
    inputDigest: digest,
    blockNumber: Number(latestBlock),
  })
  if (!saved)
    throw new Error("Relayer lease expired before transaction persistence")
  return { nonce: BigInt(reservation.nonce), serialized, transactionHash }
}

export async function relayPersistedOperation(env, { operationId, owner }) {
  if (
    !/^[0-9a-f-]{36}$/i.test(operationId || "") ||
    !/^0x[0-9a-f]{40}$/i.test(owner || "")
  )
    throw new Error("Invalid operation identity")
  const db = env.GUARDIAN_IDENTITY_DB
  // The stop switch also holds broadcasts already in progress.
  await requirePaymentsOpen(db)
  try {
    const relayerKey = env.GUARDIAN_RELAYER_PRIVATE_KEY?.trim()
    if (!relayerKey)
      throw new Error("Relayer key is not configured in relayer service")
    const account = privateKeyToAccount(relayerKey)
    if (
      env.GUARDIAN_EXPECTED_RELAYER_ADDRESS &&
      getAddress(env.GUARDIAN_EXPECTED_RELAYER_ADDRESS) !==
        getAddress(account.address)
    )
      throw new Error(
        "Configured relayer key does not match its released address"
      )
    const row = await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .bind(operationId.toLowerCase(), getAddress(owner).toLowerCase())
      .first()
    if (!row || !row.intent_json || !row.signature || !row.request_hash)
      throw new Error("Signed payment operation is unavailable")
    const context = await paymentOperationContext(env, { row, owner })
    if (!["relaying", "submission-unknown", "dropped"].includes(row.status))
      throw new Error("Operation is not eligible for relay")
    if (row.signed_raw_tx && row.tx_hash) {
      const raw = row.signed_raw_tx
      const transaction = parseTransaction(raw)
      const expectedData = encodeFunctionData({
        abi: vaultAbi,
        functionName: "requestPayment",
        args: [parseIntent(row.intent_json), row.signature],
      })
      if (
        keccak256(raw).toLowerCase() !== row.tx_hash.toLowerCase() ||
        transaction.chainId !== context.chainId ||
        getAddress(transaction.to) !== context.deployment.vault ||
        (transaction.value || 0n) !== 0n ||
        transaction.data?.toLowerCase() !== expectedData.toLowerCase() ||
        String(transaction.nonce) !== row.relayer_nonce ||
        getAddress(
          await recoverTransactionAddress({ serializedTransaction: raw })
        ) !== getAddress(account.address)
      )
        throw new Error("Stored transaction identity mismatch")
      try {
        await context.client.getTransaction({ hash: row.tx_hash })
        await db
          .prepare(
            "UPDATE payment_operations SET status='submitted',dropped_at=NULL,updated_at=? WHERE operation_id=? AND owner_address=? AND tx_hash=? AND status IN ('submission-unknown','dropped','relaying')"
          )
          .bind(Date.now(), row.operation_id, row.owner_address, row.tx_hash)
          .run()
        return {
          status: "submitted",
          transactionHash: row.tx_hash,
          nonce: row.relayer_nonce,
        }
      } catch {
        try {
          const wallet = createWalletClient({
            account,
            chain: {
              id: context.chainId,
              name: "Guardian configured EVM",
              nativeCurrency: {
                name: "Native asset",
                symbol: "NATIVE",
                decimals: 18,
              },
              rpcUrls: { default: { http: [context.rpcUrl] } },
            },
            transport: http(context.rpcUrl, {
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
          await wallet.sendRawTransaction({
            serializedTransaction: row.signed_raw_tx,
          })
          await db
            .prepare(
              "UPDATE payment_operations SET status='submitted',dropped_at=NULL,updated_at=? WHERE operation_id=? AND owner_address=? AND tx_hash=? AND status IN ('relaying','submission-unknown','dropped')"
            )
            .bind(Date.now(), row.operation_id, row.owner_address, row.tx_hash)
            .run()
          return {
            status: "submitted",
            transactionHash: row.tx_hash,
            nonce: row.relayer_nonce,
          }
        } catch {
          return {
            status: "submission-unknown",
            transactionHash: row.tx_hash,
            nonce: row.relayer_nonce,
          }
        }
      }
    }
    if (row.status !== "relaying")
      throw new Error("Operation has no recoverable raw transaction")
    const intent = parseIntent(row.intent_json)
    // The operation was prepared for one agent; relay nothing else.
    if (row.agent_id && String(intent.agentId) !== String(row.agent_id))
      throw new Error("Stored intent names another agent")
    const digest = paymentIntentDigest(
      context.chainId,
      context.deployment.vault,
      intent
    )
    if (digest.toLowerCase() !== row.request_hash.toLowerCase())
      throw new Error("Stored request digest mismatch")
    const recovered = await recoverTypedDataAddress({
      domain: {
        name: "GuardianVault",
        version: "1",
        chainId: context.chainId,
        verifyingContract: context.deployment.vault,
      },
      types: paymentIntentTypes,
      primaryType: "PaymentIntent",
      message: intent,
      signature: row.signature,
    })
    if (
      getAddress(recovered) !== getAddress(intent.agentSigner) ||
      getAddress(recovered) === getAddress(owner)
    )
      throw new Error(
        "Agent intent signature does not match the stored mandate signer"
      )
    if (
      getAddress(owner) !== getAddress(context.expectedOwner) ||
      getAddress(
        await context.client.readContract({
          address: context.deployment.vault,
          abi: vaultAbi,
          functionName: "owner",
        })
      ) !== getAddress(owner)
    )
      throw new Error("Current vault owner binding failed")
    const mandate = await context.client.readContract({
      address: context.deployment.passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [intent.agentId],
    })
    if (
      getAddress(mandate.owner) !== getAddress(owner) ||
      getAddress(mandate.vault) !== context.deployment.vault ||
      getAddress(mandate.signer) !== getAddress(recovered)
    )
      throw new Error("Relayer mandate binding failed")
    const calldata = encodeFunctionData({
      abi: vaultAbi,
      functionName: "requestPayment",
      args: [intent, row.signature],
    })
    const relayerAddress = getAddress(account.address)
    if (
      relayerAddress === getAddress(owner) ||
      relayerAddress === getAddress(recovered)
    )
      throw new Error("Relayer role is not distinct")
    const gasLimit = BigInt(env.GUARDIAN_RELAYER_GAS_LIMIT || "0")
    if (gasLimit < 21000n || gasLimit > 1500000n)
      throw new Error("Relayer gas limit is invalid")
    const [pendingNonce, latestBlock, feeEstimate] = await Promise.all([
      context.client.getTransactionCount({
        address: relayerAddress,
        blockTag: "pending",
      }),
      context.client.getBlockNumber(),
      context.client
        .estimateFeesPerGas()
        .catch(async () => ({ gasPrice: await context.client.getGasPrice() })),
    ])
    const gas = await context.client
      .estimateGas({
        account: relayerAddress,
        to: context.deployment.vault,
        data: calldata,
      })
      .catch(() => gasLimit)
    if (gas > gasLimit)
      throw new Error("Payment call exceeds the configured relayer gas limit")
    const feeOptions =
      feeEstimate.maxFeePerGas !== undefined &&
      feeEstimate.maxPriorityFeePerGas !== undefined
        ? {
            type: "eip1559",
            maxFeePerGas: feeEstimate.maxFeePerGas,
            maxPriorityFeePerGas: feeEstimate.maxPriorityFeePerGas,
          }
        : { type: "legacy", gasPrice: feeEstimate.gasPrice }
    const maxFeePerGas = feeOptions.maxFeePerGas ?? feeOptions.gasPrice
    if (typeof maxFeePerGas !== "bigint" || maxFeePerGas <= 0n)
      throw new Error("Relayer fee estimate is invalid")
    if (
      env.GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI &&
      (!/^\d+$/.test(env.GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI) ||
        maxFeePerGas > BigInt(env.GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI))
    )
      throw new Error("Relayer fee estimate exceeds its configured ceiling")
    const requiredGasBudget = gasLimit * maxFeePerGas
    if (
      env.GUARDIAN_RELAYER_MAX_COST_WEI &&
      (!/^\d+$/.test(env.GUARDIAN_RELAYER_MAX_COST_WEI) ||
        requiredGasBudget > BigInt(env.GUARDIAN_RELAYER_MAX_COST_WEI))
    )
      throw new Error("Relayer transaction exceeds its reserved gas ceiling")
    const availableGasBudget = await context.client.getBalance({
      address: relayerAddress,
    })
    if (availableGasBudget < requiredGasBudget)
      throw new Error("Relayer gas budget is insufficient")
    // Take this vault's share of the daily gas budget before holding the shared
    // relayer nonce, so an exhausted tenant cannot block the others.
    if (
      context.tenant &&
      !(await reserveTenantGas(db, {
        chainId: context.chainId,
        vault: context.deployment.vault,
        operationId: row.operation_id,
        owner: row.owner_address,
        amount: requiredGasBudget,
        limits: gasLimitsFromEnv(env),
      }))
    )
      throw new Error("Daily relayer gas budget for this vault is used up")
    // A payment stuck past its deadline holds the shared nonce; cancel it and
    // try once more before giving up.
    const allocate = () =>
      allocateAndSign(
        db,
        row,
        relayerAddress,
        pendingNonce,
        latestBlock,
        account,
        {
          chainId: context.chainId,
          to: context.deployment.vault,
          data: calldata,
          value: 0n,
          gas: gasLimit,
          ...feeOptions,
        },
        context.deployment.vault,
        digest
      )
    let allocated
    try {
      allocated = await allocate()
    } catch (error) {
      if (error?.message !== "Relayer nonce is reserved by another operation")
        throw error
      const cleared = await cancelStuckRelays(env, { client: context.client })
      if (!cleared.settled.length) throw error
      allocated = await allocate()
    }
    const { nonce, serialized, transactionHash } = allocated
    try {
      const wallet = createWalletClient({
        account,
        chain: {
          id: context.chainId,
          name: "Guardian configured EVM",
          nativeCurrency: {
            name: "Native asset",
            symbol: "NATIVE",
            decimals: 18,
          },
          rpcUrls: { default: { http: [context.rpcUrl] } },
        },
        transport: http(context.rpcUrl, {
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
      const broadcastHash = await wallet.sendRawTransaction({
        serializedTransaction: serialized,
      })
      if (broadcastHash.toLowerCase() !== transactionHash.toLowerCase())
        throw new Error("RPC returned an unexpected transaction hash")
      await db
        .prepare(
          "UPDATE payment_operations SET status='submitted',updated_at=? WHERE operation_id=? AND owner_address=? AND tx_hash=? AND status='submission-unknown'"
        )
        .bind(
          Date.now(),
          row.operation_id,
          row.owner_address,
          transactionHash.toLowerCase()
        )
        .run()
      return {
        status: "submitted",
        transactionHash: transactionHash.toLowerCase(),
        nonce: nonce.toString(),
      }
    } catch {
      return {
        status: "submission-unknown",
        transactionHash: transactionHash.toLowerCase(),
        nonce: nonce.toString(),
      }
    }
  } finally {
    // D1 connections are managed by the Worker runtime.
  }
}
