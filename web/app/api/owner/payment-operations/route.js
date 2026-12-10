import "server-only"
import { createHash, randomBytes } from "node:crypto"
import { basename, dirname, join } from "node:path"
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  getAddress,
  http,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { paymentIntentDigest } from "@/shared/typed-data.mjs"
import { exactBaseUnits } from "@/shared/asset-amount.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { signPaymentIntent } from "@/server/payments/signer.mjs"
import { relayPaymentIntent } from "@/server/payments/relayer.mjs"
import { getActiveAgentId } from "@/server/owner-settings.mjs"
import { openPaymentDatabase } from "@/server/payments/storage.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import {
  postCloudflarePayment,
  getCloudflarePayment,
} from "@/server/payments/cloudflare-owner-route.mjs"
import {
  recoverByRequestHash,
  reconcileRelayerNonce,
} from "@/server/payments/reconcile-submission.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const maxBodyBytes = 4096
const maxPurposeLength = 240

function json(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })
}

function openDatabase() {
  const cwd = process.cwd()
  const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
  const { db } = openPaymentDatabase(root)
  return { db, root }
}

async function readBody(request) {
  if (!request.body) throw new Error("Missing request body")
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBodyBytes) {
      await reader.cancel()
      throw new Error("Request too large")
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

function validateInput(input) {
  if (
    !input ||
    typeof input.operationId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      input.operationId
    ) ||
    typeof input.payeeId !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(input.payeeId) ||
    typeof input.proposedRecipient !== "string" ||
    !/^0x[0-9a-f]{40}$/i.test(input.proposedRecipient) ||
    typeof input.amount !== "string" ||
    !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(input.amount) ||
    typeof input.purpose !== "string" ||
    input.purpose.length < 1 ||
    input.purpose.length > maxPurposeLength
  )
    throw new Error("Invalid payment proposal")
  return {
    operationId: input.operationId.toLowerCase(),
    payeeId: input.payeeId.toLowerCase(),
    proposedRecipient: getAddress(input.proposedRecipient),
    amount: input.amount,
    purpose: input.purpose,
  }
}

function sessionAddress(request, db, config, { write = false } = {}) {
  if (
    (write && request.headers.get("origin") !== config.origin) ||
    request.headers.get("host") !== new URL(config.origin).host
  )
    throw new Error("Origin rejected")
  const cookie = request.headers
    .get("cookie")
    ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
  if (!cookie) throw new Error("Session required")
  const tokenHash = createHash("sha256").update(cookie[1]).digest("hex")
  const session = db
    .prepare(
      "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
    )
    .get(tokenHash, Date.now())
  const expectedOwner = process.env.GUARDIAN_EXPECTED_OWNER
  if (
    !session ||
    !expectedOwner ||
    getAddress(session.address) !== getAddress(expectedOwner)
  )
    throw new Error("Owner session required")
  return getAddress(session.address)
}

async function requireCurrentOwner(root, config, owner) {
  const manifest =
    process.env.GUARDIAN_DEPLOYMENT_JSON ||
    (await import("node:fs/promises").then(({ readFile }) =>
      readFile(join(root, "deployments", `${config.profile}.json`), "utf8")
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
  if ((await client.getChainId()) !== config.chainId)
    throw new Error("Configured RPC chain mismatch")
  const currentOwner = await client.readContract({
    address: deployment.vault,
    abi: vaultAbi,
    functionName: "owner",
  })
  if (getAddress(currentOwner) !== owner)
    throw new Error("Owner session required")
}

function operationView(row) {
  return {
    operationId: row.operation_id,
    status: row.status,
    transactionHash: row.tx_hash,
    replacementHash: row.replacement_hash,
    requestHash: row.request_hash,
    decision: row.decision,
    reasonCode: row.reason_code,
    movementSource: row.movement_source,
    statusDetail: row.status_detail,
    relayerNonce: row.relayer_nonce,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  }
}

function serializeIntent(intent) {
  return JSON.stringify(intent, (_, value) =>
    typeof value === "bigint" ? value.toString() : value
  )
}

export async function POST(request) {
  if (process.env.GUARDIAN_RUNTIME === "cloudflare") {
    try {
      return await postCloudflarePayment(
        request,
        await openOwnerState(),
        loadConfig()
      )
    } catch {
      return json({ error: "Payment service unavailable." }, 503)
    }
  }
  let db
  let operationIdForFailure
  let ownerForFailure
  let resumeOperation = null
  try {
    const config = loadConfig()
    const opened = openDatabase()
    db = opened.db
    const owner = sessionAddress(request, db, config, { write: true })
    await requireCurrentOwner(opened.root, config, owner)
    const proposal = validateInput(await readBody(request))
    operationIdForFailure = proposal.operationId
    ownerForFailure = owner.toLowerCase()
    const payloadHash = createHash("sha256")
      .update(
        JSON.stringify({
          payeeId: proposal.payeeId,
          proposedRecipient: proposal.proposedRecipient.toLowerCase(),
          amount: proposal.amount,
          purpose: proposal.purpose,
        })
      )
      .digest("hex")
    const now = Date.now()
    db.exec("BEGIN IMMEDIATE")
    try {
      const existing = db
        .prepare(
          "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
        )
        .get(proposal.operationId, owner.toLowerCase())
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          db.exec("ROLLBACK")
          return json(
            { error: "Operation ID was used with different input." },
            409
          )
        }
        if (
          [
            "confirmed-executed",
            "confirmed-denied",
            "reverted",
            "replaced",
            "failed",
          ].includes(existing.status)
        ) {
          db.exec("COMMIT")
          return json(operationView(existing))
        }
        if (
          existing.tx_hash &&
          !["submission-unknown", "dropped", "orphaned"].includes(
            existing.status
          )
        ) {
          db.exec("COMMIT")
          return json(operationView(existing))
        }
        if (
          ["processing", "signing-requested", "relaying"].includes(
            existing.status
          )
        ) {
          const leaseExpired = now - existing.updated_at > 120_000
          if (!leaseExpired) {
            db.exec("COMMIT")
            return json(operationView(existing), 202)
          }
          if (existing.intent_json && existing.signature) {
            db.prepare(
              "UPDATE payment_operations SET status='signed',updated_at=? WHERE operation_id=? AND owner_address=?"
            ).run(now, proposal.operationId, owner.toLowerCase())
            resumeOperation = { ...existing, status: "signed" }
          } else {
            db.prepare(
              "UPDATE payment_operations SET status='queued',updated_at=? WHERE operation_id=? AND owner_address=?"
            ).run(now, proposal.operationId, owner.toLowerCase())
          }
        } else if (
          ["signed", "submission-unknown", "dropped", "orphaned"].includes(
            existing.status
          ) &&
          existing.intent_json &&
          existing.signature
        ) {
          resumeOperation = existing
        } else if (existing.status !== "queued") {
          db.exec("COMMIT")
          return json(operationView(existing), 202)
        }
        db.exec("COMMIT")
      } else {
        const dailyLimit = Number(
          process.env.GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY || 10
        )
        if (
          !Number.isSafeInteger(dailyLimit) ||
          dailyLimit < 1 ||
          dailyLimit > 100
        )
          throw new Error(
            "Payment operation rate limit configuration is invalid"
          )
        const utcStart = new Date(now)
        utcStart.setUTCHours(0, 0, 0, 0)
        const dailyCount = db
          .prepare(
            "SELECT COUNT(*) AS total FROM payment_operations WHERE owner_address=? AND created_at>=?"
          )
          .get(owner.toLowerCase(), utcStart.getTime())
        if (Number(dailyCount.total) >= dailyLimit) {
          db.exec("ROLLBACK")
          return json(
            { error: "The daily payment operation limit has been reached." },
            429
          )
        }
        db.prepare(
          "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at) VALUES (?,?,?,'queued',?,?)"
        ).run(proposal.operationId, owner.toLowerCase(), payloadHash, now, now)
        db.exec("COMMIT")
      }
    } catch (error) {
      try {
        db.exec("ROLLBACK")
      } catch {}
      throw error
    }

    if (resumeOperation) {
      const claimed = db
        .prepare(
          "UPDATE payment_operations SET status='relaying',updated_at=? WHERE operation_id=? AND owner_address=? AND status IN ('signed','submission-unknown','dropped','orphaned')"
        )
        .run(Date.now(), proposal.operationId, owner.toLowerCase())
      if (Number(claimed.changes) !== 1) {
        const current = db
          .prepare(
            "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
          )
          .get(proposal.operationId, owner.toLowerCase())
        return json(operationView(current), 202)
      }
      const manifest = process.env.GUARDIAN_DEPLOYMENT_JSON
        ? process.env.GUARDIAN_DEPLOYMENT_JSON
        : await import("node:fs/promises").then(({ readFile }) =>
            readFile(
              join(opened.root, "deployments", `${config.profile}.json`),
              "utf8"
            )
          )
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
      if ((await client.getChainId()) !== config.chainId)
        throw new Error("Configured RPC chain mismatch")
      const currentOwner = await client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
      })
      if (getAddress(currentOwner) !== owner)
        throw new Error("Session is not the current vault owner")
      const relayed = await relayPaymentIntent({
        operationId: proposal.operationId,
        owner,
      })
      db.prepare(
        "UPDATE payment_operations SET status=?,tx_hash=COALESCE(?,tx_hash),relayer_nonce=COALESCE(?,relayer_nonce),status_detail=NULL,updated_at=? WHERE operation_id=? AND owner_address=?"
      ).run(
        relayed.status,
        relayed.transactionHash || null,
        relayed.nonce || null,
        Date.now(),
        proposal.operationId,
        owner.toLowerCase()
      )
      return json({
        operationId: proposal.operationId,
        status: relayed.status,
        transactionHash: relayed.transactionHash || null,
        requestHash: resumeOperation.request_hash,
      })
    }

    const claimed = db
      .prepare(
        "UPDATE payment_operations SET status='processing',updated_at=? WHERE operation_id=? AND owner_address=? AND status='queued'"
      )
      .run(Date.now(), proposal.operationId, owner.toLowerCase())
    if (Number(claimed.changes) !== 1) {
      const current = db
        .prepare(
          "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
        )
        .get(proposal.operationId, owner.toLowerCase())
      return json(operationView(current), 202)
    }

    const manifest = process.env.GUARDIAN_DEPLOYMENT_JSON
      ? process.env.GUARDIAN_DEPLOYMENT_JSON
      : await import("node:fs/promises").then(({ readFile }) =>
          readFile(
            join(opened.root, "deployments", `${config.profile}.json`),
            "utf8"
          )
        )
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
    if ((await client.getChainId()) !== config.chainId)
      throw new Error("Configured RPC chain mismatch")
    const block = await client.getBlock({ blockTag: "latest" })
    if (block.number === null || !block.hash)
      throw new Error("Chain snapshot unavailable")
    const readVault = (functionName) =>
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName,
        blockNumber: block.number,
      })
    const [vaultOwner, passportAddress, asset, frozen, policyVersion] =
      await Promise.all(
        [
          "owner",
          "passportRegistry",
          "supportedAsset",
          "frozen",
          "policyVersion",
        ].map(readVault)
      )
    if (getAddress(vaultOwner) !== owner)
      throw new Error("Session is not the current vault owner")
    if (frozen) throw new Error("Vault is frozen")
    const configuredAgentId = getActiveAgentId(
      db,
      owner,
      process.env.GUARDIAN_AGENT_ID
    )
    const maxAmount = process.env.GUARDIAN_PAYMENT_MAX_BASE_UNITS
    if (!configuredAgentId || !/^\d+$/.test(configuredAgentId))
      throw new Error("Payment agent is not configured")
    if (!maxAmount || !/^\d+$/.test(maxAmount))
      throw new Error("Payment maximum is not configured")
    const agentId = BigInt(configuredAgentId)
    const mandate = await client.readContract({
      address: getAddress(passportAddress),
      abi: passportAbi,
      functionName: "getMandate",
      args: [agentId],
      blockNumber: block.number,
    })
    if (
      getAddress(mandate.owner) !== owner ||
      getAddress(mandate.vault) !== deployment.vault
    )
      throw new Error("Agent mandate does not belong to this owner and vault")
    const payee = await client.readContract({
      address: deployment.vault,
      abi: vaultAbi,
      functionName: "approvedPayees",
      args: [proposal.payeeId],
      blockNumber: block.number,
    })
    const decimals =
      asset.toLowerCase() === zeroAddress.toLowerCase()
        ? 18
        : Number(
            await client.readContract({
              address: getAddress(asset),
              abi: [
                {
                  type: "function",
                  name: "decimals",
                  stateMutability: "view",
                  inputs: [],
                  outputs: [{ type: "uint8" }],
                },
              ],
              functionName: "decimals",
              blockNumber: block.number,
            })
          )
    const amount = exactBaseUnits(proposal.amount, decimals)
    if (amount <= 0n || amount > BigInt(maxAmount))
      throw new Error(
        "Amount must be within the configured per-operation maximum"
      )
    if (block.timestamp === null) throw new Error("Chain time unavailable")
    const nonce = BigInt(`0x${randomBytes(32).toString("hex")}`)
    const intent = {
      agentId,
      agentSigner: getAddress(mandate.signer),
      asset: getAddress(asset),
      payeeId: proposal.payeeId,
      payeeVersion: BigInt(payee[1]),
      proposedRecipient: proposal.proposedRecipient,
      amount,
      nonce,
      deadline: block.timestamp + 600n,
      policyVersion: BigInt(policyVersion),
      purposeHash: keccak256(stringToHex(proposal.purpose)),
    }
    const requestHash = paymentIntentDigest(
      config.chainId,
      deployment.vault,
      intent
    )
    if (
      (await client.getBlock({ blockNumber: block.number })).hash !== block.hash
    )
      throw new Error("Chain reorganized during payment preparation")
    db.prepare(
      "UPDATE payment_operations SET status='signing-requested',request_hash=?,prepared_block=?,prepared_block_hash=?,intent_json=?,payload_json=?,updated_at=? WHERE operation_id=? AND owner_address=? AND status='processing'"
    ).run(
      requestHash,
      Number(block.number),
      block.hash,
      serializeIntent(intent),
      JSON.stringify(proposal),
      Date.now(),
      proposal.operationId,
      owner.toLowerCase()
    )
    await signPaymentIntent({ operationId: proposal.operationId, owner })
    const signed = db
      .prepare(
        "SELECT status,signature FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(proposal.operationId, owner.toLowerCase())
    if (!signed?.signature || signed.status !== "signed")
      throw new Error("Signer service did not persist the signed operation")
    db.prepare(
      "UPDATE payment_operations SET status='relaying',updated_at=? WHERE operation_id=? AND owner_address=? AND status='signed'"
    ).run(Date.now(), proposal.operationId, owner.toLowerCase())
    const relayed = await relayPaymentIntent({
      operationId: proposal.operationId,
      owner,
    })
    db.prepare(
      "UPDATE payment_operations SET status=?,tx_hash=COALESCE(?,tx_hash),relayer_nonce=COALESCE(?,relayer_nonce),updated_at=? WHERE operation_id=? AND owner_address=?"
    ).run(
      relayed.status,
      relayed.transactionHash || null,
      relayed.nonce || null,
      Date.now(),
      proposal.operationId,
      owner.toLowerCase()
    )
    return json({
      operationId: proposal.operationId,
      status: relayed.status,
      transactionHash: relayed.transactionHash || null,
      requestHash,
    })
  } catch (error) {
    if (db && operationIdForFailure && ownerForFailure) {
      try {
        if (error?.statusCode === 409) {
          db.prepare(
            "UPDATE payment_operations SET status='signed',status_detail='An unresolved relayer nonce must be reconciled before retrying this operation.',updated_at=? WHERE operation_id=? AND owner_address=? AND signature IS NOT NULL AND relayer_nonce IS NULL"
          ).run(Date.now(), operationIdForFailure, ownerForFailure)
        } else {
          db.prepare(
            "UPDATE payment_operations SET status=CASE WHEN signed_raw_tx IS NOT NULL OR relayer_nonce IS NOT NULL THEN 'submission-unknown' WHEN signature IS NOT NULL THEN 'signed' ELSE 'failed' END,updated_at=? WHERE operation_id=? AND owner_address=? AND status IN ('queued','processing','signing-requested','signed','relaying')"
          ).run(Date.now(), operationIdForFailure, ownerForFailure)
        }
      } catch {}
    }
    const nonceConflict = error?.statusCode === 409
    return json(
      {
        error:
          error?.message === "Session required" ||
          error?.message === "Owner session required"
            ? "Connect the configured vault owner wallet to continue."
            : nonceConflict
              ? "Another relayer nonce is unresolved. Reconcile it, then retry this same operation."
              : "Payment request could not be completed. Check the owner console configuration and operation status before creating another request.",
      },
      error?.message === "Session required" ||
        error?.message === "Owner session required"
        ? 401
        : nonceConflict
          ? 409
          : 400
    )
  } finally {
    db?.close()
  }
}

async function hasNativePayoutTrace(
  rpcUrl,
  transactionHash,
  vault,
  recipient,
  amount
) {
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "debug_traceTransaction",
        params: [transactionHash, { tracer: "callTracer" }],
      }),
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return false
    const result = await response.json()
    if (!result.result) return false
    const matches = []
    const walk = (call) => {
      if (
        call?.from?.toLowerCase() === vault.toLowerCase() &&
        call?.to?.toLowerCase() === recipient.toLowerCase() &&
        typeof call.value === "string" &&
        BigInt(call.value) === BigInt(amount)
      )
        matches.push(call)
      for (const child of call?.calls || []) walk(child)
    }
    walk(result.result)
    return matches.length === 1
  } catch {
    return false
  }
}

export async function GET(request) {
  if (process.env.GUARDIAN_RUNTIME === "cloudflare") {
    try {
      return await getCloudflarePayment(
        request,
        await openOwnerState(),
        loadConfig()
      )
    } catch {
      return json({ error: "Payment service unavailable." }, 503)
    }
  }
  let db
  let decisionVersions = null
  try {
    const config = loadConfig()
    const opened = openDatabase()
    db = opened.db
    const owner = sessionAddress(request, db, config)
    await requireCurrentOwner(opened.root, config, owner)
    const operationId = new URL(request.url).searchParams.get("operationId")
    if (!operationId || !/^[0-9a-f-]{36}$/i.test(operationId))
      return json({ error: "Invalid operation ID" }, 400)
    let row = db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId.toLowerCase(), owner.toLowerCase())
    if (!row) return json({ error: "Operation not found" }, 404)
    if (row.request_hash) {
      const manifest = process.env.GUARDIAN_DEPLOYMENT_JSON
        ? process.env.GUARDIAN_DEPLOYMENT_JSON
        : await import("node:fs/promises").then(({ readFile }) =>
            readFile(
              join(opened.root, "deployments", `${config.profile}.json`),
              "utf8"
            )
          )
      const deployment = deploymentFromEnvironment(manifest, config.chainId)
      const client = createPublicClient({
        transport: http(config.rpcUrl, {
          fetchOptions: {
            headers: {
              accept: "application/json",
              "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
            },
          },
          timeout: 10000,
          retryCount: 1,
        }),
      })
      if ((await client.getChainId()) !== config.chainId)
        return json({ error: "Configured RPC chain mismatch" }, 503)
      const currentOwner = await client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
      })
      if (getAddress(currentOwner) !== owner)
        return json(
          { error: "Current vault owner authorization required" },
          403
        )
      row = await recoverByRequestHash({
        db,
        row,
        client,
        deployment,
        chainId: config.chainId,
      })
      row = await reconcileRelayerNonce({
        db,
        row,
        client,
        deployment,
        chainId: config.chainId,
      })
      if (
        row.tx_hash &&
        !["replaced", "dropped", "ambiguous"].includes(row.status)
      )
        try {
          const receipt = await client.getTransactionReceipt({
            hash: row.tx_hash,
          })
          const canonical = await client.getBlock({
            blockNumber: receipt.blockNumber,
          })
          const latest = await client.getBlockNumber()
          if (canonical.hash !== receipt.blockHash) {
            db.prepare(
              "UPDATE payment_operations SET status='orphaned',updated_at=? WHERE operation_id=? AND owner_address=?"
            ).run(Date.now(), row.operation_id, owner.toLowerCase())
          } else if (
            latest - receipt.blockNumber + 1n <
            BigInt(config.confirmations)
          ) {
            db.prepare(
              "UPDATE payment_operations SET status='confirming',updated_at=? WHERE operation_id=? AND owner_address=?"
            ).run(Date.now(), row.operation_id, owner.toLowerCase())
          } else if (receipt.status === "reverted") {
            db.prepare(
              "UPDATE payment_operations SET status='reverted',updated_at=? WHERE operation_id=? AND owner_address=?"
            ).run(Date.now(), row.operation_id, owner.toLowerCase())
          } else {
            const transaction = await client.getTransaction({
              hash: row.tx_hash,
            })
            const decodedCall = decodeFunctionData({
              abi: vaultAbi,
              data: transaction.input,
            })
            if (
              transaction.to?.toLowerCase() !==
                deployment.vault.toLowerCase() ||
              decodedCall.functionName !== "requestPayment"
            )
              throw new Error("Payment transaction binding mismatch")
            const intent = decodedCall.args[0]
            const digest = paymentIntentDigest(
              config.chainId,
              deployment.vault,
              intent
            )
            if (digest.toLowerCase() !== row.request_hash.toLowerCase())
              throw new Error("Payment request digest mismatch")
            const decoded = receipt.logs
              .filter(
                (log) =>
                  log.address.toLowerCase() === deployment.vault.toLowerCase()
              )
              .flatMap((log) => {
                try {
                  const parsed = decodeEventLog({
                    abi: vaultAbi,
                    data: log.data,
                    topics: log.topics,
                  })
                  return parsed.args.requestHash?.toLowerCase() ===
                    row.request_hash.toLowerCase()
                    ? [{ name: parsed.eventName, args: parsed.args }]
                    : []
                } catch {
                  return []
                }
              })
            const decisions = decoded.filter((event) =>
              ["PaymentExecuted", "PaymentDenied"].includes(event.name)
            )
            const contexts = decoded.filter(
              (event) => event.name === "PaymentDecisionContext"
            )
            if (decisions.length !== 1 || contexts.length !== 1) {
              db.prepare(
                "UPDATE payment_operations SET status='unavailable',updated_at=? WHERE operation_id=? AND owner_address=?"
              ).run(Date.now(), row.operation_id, owner.toLowerCase())
            } else {
              const decision = decisions[0]
              const context = contexts[0]
              decisionVersions = {
                signedPayeeVersion: intent.payeeVersion.toString(),
                decisionPayeeVersion: context.args.payeeVersion.toString(),
              }
              if (
                context.args.payeeId.toLowerCase() !==
                  intent.payeeId.toLowerCase() ||
                (decision.name === "PaymentDenied" &&
                  BigInt(decision.args.agentId) !== BigInt(intent.agentId)) ||
                (decision.name === "PaymentExecuted" &&
                  (BigInt(context.args.payeeVersion) !==
                    BigInt(intent.payeeVersion) ||
                    decision.args.payeeId.toLowerCase() !==
                      intent.payeeId.toLowerCase() ||
                    decision.args.payout.toLowerCase() !==
                      intent.proposedRecipient.toLowerCase() ||
                    context.args.payeeActive !== true ||
                    BigInt(decision.args.amount) !== BigInt(intent.amount)))
              )
                throw new Error(
                  "Payment decision context does not match the signed intent"
                )
              const status =
                decision.name === "PaymentExecuted"
                  ? "confirmed-executed"
                  : "confirmed-denied"
              let movementSource = "payment-denied-no-transfer"
              if (decision.name === "PaymentExecuted") {
                if (intent.asset.toLowerCase() === zeroAddress.toLowerCase()) {
                  movementSource = (await hasNativePayoutTrace(
                    config.rpcUrl,
                    row.tx_hash,
                    deployment.vault,
                    decision.args.payout,
                    decision.args.amount
                  ))
                    ? "native-call-trace"
                    : "unverified-native-block-movement"
                } else {
                  const transferAbi = [
                    {
                      type: "event",
                      name: "Transfer",
                      anonymous: false,
                      inputs: [
                        { name: "from", type: "address", indexed: true },
                        { name: "to", type: "address", indexed: true },
                        { name: "value", type: "uint256", indexed: false },
                      ],
                    },
                  ]
                  const transferEvents = receipt.logs.filter((log) => {
                    if (
                      log.address.toLowerCase() !== intent.asset.toLowerCase()
                    )
                      return false
                    try {
                      const event = decodeEventLog({
                        abi: transferAbi,
                        data: log.data,
                        topics: log.topics,
                      })
                      return (
                        event.args.from.toLowerCase() ===
                          deployment.vault.toLowerCase() &&
                        event.args.to.toLowerCase() ===
                          decision.args.payout.toLowerCase() &&
                        BigInt(event.args.value) ===
                          BigInt(decision.args.amount)
                      )
                    } catch {
                      return false
                    }
                  })
                  movementSource =
                    transferEvents.length === 1
                      ? "token-transfer-log"
                      : "unverified-token-movement"
                }
              }
              db.prepare(
                "UPDATE payment_operations SET status=?,decision=?,reason_code=?,movement_source=?,updated_at=? WHERE operation_id=? AND owner_address=?"
              ).run(
                status,
                decision.name,
                decision.args.reasonCode === undefined
                  ? null
                  : Number(decision.args.reasonCode),
                movementSource,
                Date.now(),
                row.operation_id,
                owner.toLowerCase()
              )
            }
          }
        } catch (error) {
          if (
            ![
              "TransactionNotFoundError",
              "TransactionReceiptNotFoundError",
            ].includes(error?.name)
          )
            throw error
        }
    }
    const updated = db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId.toLowerCase(), owner.toLowerCase())
    return json({ ...operationView(updated), ...decisionVersions })
  } catch (error) {
    const status =
      error?.message === "Session required" ||
      error?.message === "Owner session required"
        ? 401
        : error?.message === "Origin rejected"
          ? 403
          : 400
    return json(
      {
        error:
          error instanceof Error ? error.message : "Payment status unavailable",
      },
      status
    )
  } finally {
    db?.close()
  }
}
