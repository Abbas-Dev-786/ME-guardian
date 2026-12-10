import {
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  recoverTypedDataAddress,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import {
  paymentIntentDigest,
  paymentIntentTypes,
} from "../../shared/typed-data.mjs"
import { openPaymentDatabase } from "./storage.mjs"
import { startWorker } from "./worker-http.mjs"
import { loadWorkerContext } from "./worker-config.mjs"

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
  db.exec("BEGIN IMMEDIATE")
  try {
    const fresh = db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(row.operation_id, row.owner_address)
    if (fresh.signed_raw_tx && fresh.tx_hash) {
      db.exec("COMMIT")
      return {
        nonce: BigInt(fresh.relayer_nonce),
        serialized: fresh.signed_raw_tx,
        transactionHash: fresh.tx_hash,
      }
    }
    const abandoned = db
      .prepare(
        "SELECT operation_id FROM payment_operations WHERE relayer_address=? AND relayer_nonce IS NOT NULL AND status NOT IN ('confirmed-executed','confirmed-denied','reverted','replaced') AND operation_id<>? LIMIT 1"
      )
      .get(relayerAddress.toLowerCase(), row.operation_id)
    if (abandoned)
      throw Object.assign(
        new Error(
          "An unresolved relayer nonce must be reconciled before another operation can be broadcast"
        ),
        { statusCode: 409 }
      )
    const state = db
      .prepare(
        "SELECT next_nonce FROM payment_relayer_state WHERE relayer_address=?"
      )
      .get(relayerAddress.toLowerCase())
    const stateNonce = state ? BigInt(state.next_nonce) : 0n
    const nonce =
      fresh.relayer_nonce === null || fresh.relayer_nonce === undefined
        ? [BigInt(pendingNonce), stateNonce].reduce(
            (max, value) => (value > max ? value : max),
            0n
          )
        : BigInt(fresh.relayer_nonce)
    const serialized = await account.signTransaction({
      ...transaction,
      nonce: Number(nonce),
    })
    const transactionHash = keccak256(serialized).toLowerCase()
    const saved = db
      .prepare(
        `UPDATE payment_operations SET relayer_address=?,relayer_nonce=?,broadcast_after_block=COALESCE(broadcast_after_block,?),submission_started_at=COALESCE(submission_started_at,?),tx_hash=?,signed_raw_tx=?,status='submission-unknown',updated_at=? WHERE operation_id=? AND owner_address=? AND tx_hash IS NULL`
      )
      .run(
        relayerAddress.toLowerCase(),
        nonce.toString(),
        Number(latestBlock),
        Date.now(),
        transactionHash,
        serialized,
        Date.now(),
        row.operation_id,
        row.owner_address
      )
    if (Number(saved.changes) !== 1)
      throw new Error("Operation changed during transaction signing")
    db.prepare(
      `INSERT INTO payment_relayer_state (relayer_address,next_nonce,updated_at) VALUES (?,?,?)
      ON CONFLICT(relayer_address) DO UPDATE SET next_nonce=excluded.next_nonce,updated_at=excluded.updated_at`
    ).run(
      relayerAddress.toLowerCase(),
      (nonce + 1n > stateNonce ? nonce + 1n : stateNonce).toString(),
      Date.now()
    )
    db.prepare(
      `INSERT OR IGNORE INTO payment_operation_transactions
      (operation_id,owner_address,tx_hash,relayer_address,relayer_nonce,to_address,input_digest,transaction_kind,first_seen_at)
      VALUES (?,?,?,?,?,?,?,'original',?)`
    ).run(
      row.operation_id,
      row.owner_address,
      transactionHash,
      relayerAddress.toLowerCase(),
      nonce.toString(),
      vault.toLowerCase(),
      digest.toLowerCase(),
      Date.now()
    )
    db.exec("COMMIT")
    return { nonce, serialized, transactionHash }
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

async function relayPersistedOperation({ operationId, owner }) {
  if (
    !/^[0-9a-f-]{36}$/i.test(operationId || "") ||
    !/^0x[0-9a-f]{40}$/i.test(owner || "")
  )
    throw new Error("Invalid operation identity")
  const context = await loadWorkerContext()
  const db = openPaymentDatabase(context.root, context.statePath).db
  try {
    const relayerKey = process.env.GUARDIAN_RELAYER_PRIVATE_KEY
    if (!relayerKey)
      throw new Error("Relayer key is not configured in relayer service")
    const account = privateKeyToAccount(relayerKey)
    const row = db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId.toLowerCase(), getAddress(owner).toLowerCase())
    if (!row || !row.intent_json || !row.signature || !row.request_hash)
      throw new Error("Signed payment operation is unavailable")
    if (!["relaying", "submission-unknown", "dropped"].includes(row.status))
      throw new Error("Operation is not eligible for relay")
    if (row.signed_raw_tx && row.tx_hash) {
      try {
        await context.client.getTransaction({ hash: row.tx_hash })
        return {
          status: row.status,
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
          db.prepare(
            "UPDATE payment_operations SET status='submitted',dropped_at=NULL,updated_at=? WHERE operation_id=? AND owner_address=?"
          ).run(Date.now(), row.operation_id, row.owner_address)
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
    const gasLimit = BigInt(process.env.GUARDIAN_RELAYER_GAS_LIMIT || "0")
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
    const requiredGasBudget = gasLimit * maxFeePerGas
    const availableGasBudget = await context.client.getBalance({
      address: relayerAddress,
    })
    if (availableGasBudget < requiredGasBudget)
      throw new Error("Relayer gas budget is insufficient")
    const { nonce, serialized, transactionHash } = await allocateAndSign(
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
      db.prepare(
        "UPDATE payment_operations SET status='submitted',updated_at=? WHERE operation_id=? AND owner_address=? AND tx_hash=?"
      ).run(
        Date.now(),
        row.operation_id,
        row.owner_address,
        transactionHash.toLowerCase()
      )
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
    db.close()
  }
}

if (!process.env.GUARDIAN_RELAYER_PRIVATE_KEY)
  throw new Error("Relayer role key is missing from its role environment")
const startupRelayer = privateKeyToAccount(
  process.env.GUARDIAN_RELAYER_PRIVATE_KEY
)
if (
  getAddress(startupRelayer.address) ===
  getAddress(process.env.GUARDIAN_EXPECTED_OWNER)
)
  throw new Error("Relayer role must be distinct from the owner")
if (!/^\d+$/.test(process.env.GUARDIAN_RELAYER_GAS_LIMIT || ""))
  throw new Error("Relayer gas limit is missing from its role environment")
let relayQueue = Promise.resolve()
function queueRelay(payload) {
  const result = relayQueue.then(() => relayPersistedOperation(payload))
  relayQueue = result.catch(() => {})
  return result
}
startWorker({
  role: "relay",
  port: Number(process.env.GUARDIAN_RELAYER_PORT || 4312),
  token: process.env.GUARDIAN_RELAYER_AUTH_TOKEN,
  handler: queueRelay,
})
