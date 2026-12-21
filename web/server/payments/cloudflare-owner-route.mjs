import { createHash, randomBytes, randomUUID } from "node:crypto"
import { getAddress, keccak256, stringToHex, zeroAddress } from "viem"
import { exactBaseUnits } from "../../shared/asset-amount.mjs"
import {
  invoiceReferenceProblem,
  normalizeInvoiceReference,
} from "../../shared/agent-request.mjs"
import {
  paymentIntentDigest,
  paymentIntentTypes,
} from "../../shared/typed-data.mjs"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import {
  AccessError,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
  sessionWallet,
} from "../vaults/access.mjs"
import { agentForVault } from "../vaults/agents.mjs"
import { settleTenantGas } from "./tenant-gas.mjs"
import { settleMinedRelays } from "./relayer-queue.mjs"
import { PaymentsPaused, requirePaymentsOpen } from "./platform-control.mjs"
import {
  MandateConflict,
  currentMandates,
  requireOnlyActive,
} from "../vaults/mandates.mjs"
import { readPaymentReceipt } from "../verification/payment-receipt.mjs"
import { heldOutcome } from "./held-outcome.mjs"
import {
  expireIfUnsigned,
  expireSignedUnbroadcast,
} from "./unsigned-expiry.mjs"
import {
  recoverByRequestHash,
  reconcileRelayerNonce,
} from "./reconcile-submission.mjs"

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })
const view = (r) => ({
  operationId: r.operation_id,
  status: r.status,
  transactionHash: r.tx_hash,
  // For a held payment the owner approved: the finalizeHeld transaction.
  settlementTransactionHash: r.settlement_tx_hash ?? null,
  replacementHash: r.replacement_hash,
  requestHash: r.request_hash,
  decision: r.decision,
  reasonCode: r.reason_code,
  movementSource: r.movement_source,
  statusDetail: r.status_detail,
  relayerNonce: r.relayer_nonce,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
})
// A proposal refused with a message the owner can act on (HTTP 400).
class ProposalRejected extends Error {}

export const INVOICE_REFERENCE_REQUIRED =
  "invoiceReference is required: enter the supplier's invoice number or another ID unique to this invoice, so Guardian can refuse paying the same invoice twice."

const serialise = (value) =>
  JSON.stringify(value, (_, item) =>
    typeof item === "bigint" ? item.toString() : item
  )

function validate(input) {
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
    input.purpose.length > 240
  )
    throw new Error("Invalid proposal")
  // A missing reference is allowed only to continue an operation recorded
  // before references were required; postCloudflarePayment checks that. A
  // reference that is sent must be valid.
  const reference = input.invoiceReference ?? null
  if (reference !== null) {
    const problem = invoiceReferenceProblem(reference)
    if (problem) throw new ProposalRejected(problem)
  }
  // Body fields such as `vault` or `chainId` are ignored: the vault comes from
  // the x-guardian-vault header (one of the wallet's own) and the chain from config.
  return {
    operationId: input.operationId.toLowerCase(),
    payeeId: input.payeeId.toLowerCase(),
    proposedRecipient: getAddress(input.proposedRecipient),
    amount: input.amount,
    purpose: input.purpose,
    ...(reference === null ? {} : { invoiceReference: reference.trim() }),
  }
}

// The stored proposal's hash. cloudflare-signer.mjs recomputes it from
// payload_json, so both build the same object. A proposal without an invoice
// reference hashes as it did before references existed.
export function proposalPayloadHash(proposal) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        payeeId: proposal.payeeId.toLowerCase(),
        proposedRecipient: getAddress(proposal.proposedRecipient).toLowerCase(),
        amount: proposal.amount,
        purpose: proposal.purpose,
        ...(proposal.invoiceReference === undefined
          ? {}
          : { invoiceReference: proposal.invoiceReference }),
      })
    )
    .digest("hex")
}

// The key that matches payments of one invoice: the same chain, vault,
// supplier and normalized reference. Stored as payment_operations.invoice_key
// (migration 0027).
export function invoiceKey({ chainId, vault, payeeId, invoiceReference }) {
  const oldNormalization = invoiceReference
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
  return createHash("sha256")
    .update(
      [
        Number(chainId),
        vault.toLowerCase(),
        payeeId.toLowerCase(),
        oldNormalization,
      ].join("|")
    )
    .digest("hex")
}

export function canonicalInvoiceKey({
  chainId,
  vault,
  payeeId,
  invoiceReference,
}) {
  return createHash("sha256")
    .update(
      [
        Number(chainId),
        vault.toLowerCase(),
        payeeId.toLowerCase(),
        normalizeInvoiceReference(invoiceReference),
      ].join("|")
    )
    .digest("hex")
}

// An intent's deadline must be this far in the past (wall clock) before a
// failed or reverted operation stops holding its invoice. The deadline is
// chain time; the margin covers a chain clock that lags the server's.
export const INVOICE_RELEASE_GRACE_SECONDS = 600

// Operations that no longer hold their invoice: no funds moved and none can.
// Every other status holds it, including in-flight, held, paid, ambiguous,
// dropped, orphaned and replaced ones, which can still (or did) pay. Binds,
// in order: the legacy flag (1 or 0) and the release time in unix seconds,
// twice.
const RELEASED_INVOICE = `(
  status IN ('expired-unsigned','expired-signed','confirmed-denied','cancelled','held-declined','held-expired','held-expired-unclosed')
  OR (status='failed' AND signature IS NULL AND (intent_json IS NULL OR ?=1 OR CAST(json_extract(intent_json,'$.deadline') AS INTEGER) < ?))
  OR (status='reverted' AND intent_json IS NOT NULL AND CAST(json_extract(intent_json,'$.deadline') AS INTEGER) < ?)
)`
const releasedArgs = (legacy, now) => {
  const releaseBefore = Math.floor(now / 1000) - INVOICE_RELEASE_GRACE_SECONDS
  return [legacy ? 1 : 0, releaseBefore, releaseBefore]
}

// The operation that holds `key`, if any.
export async function invoiceHolder(
  db,
  key,
  { canonicalKey = null, legacy = false, now, scope = null }
) {
  const holder = await db
    .prepare(
      `SELECT operation_id,status FROM payment_operations WHERE (invoice_key=? OR canonical_invoice_key=?) AND NOT ${RELEASED_INVOICE} ORDER BY created_at LIMIT 1`
    )
    .get(key, canonicalKey, ...releasedArgs(legacy, now))
  if (holder || !scope || !canonicalKey) return holder

  // Rows written before migration 0030 have only the old separator-sensitive
  // hash. Recover their reference from the stored proposal and apply the new
  // normalization so punctuation changes cannot make a paid invoice reusable.
  let cursor = ""
  for (;;) {
    const result = await db
      .prepare(
        `SELECT operation_id,status,payload_json FROM payment_operations
         WHERE owner_address=? AND chain_id=? AND lower(vault_address)=lower(?)
           AND lower(json_extract(payload_json,'$.payeeId'))=lower(?)
           AND invoice_key IS NOT NULL AND canonical_invoice_key IS NULL
           AND operation_id>? AND NOT ${RELEASED_INVOICE}
         ORDER BY operation_id LIMIT 250`
      )
      .all(
        scope.owner.toLowerCase(),
        scope.chainId,
        scope.vault,
        scope.payeeId,
        cursor,
        ...releasedArgs(legacy, now)
      )
    const rows = result?.results || []
    for (const row of rows) {
      cursor = row.operation_id
      try {
        const payload = JSON.parse(row.payload_json)
        if (
          typeof payload.invoiceReference === "string" &&
          canonicalInvoiceKey({
            ...scope,
            invoiceReference: payload.invoiceReference,
          }) === canonicalKey
        )
          return row
      } catch {
        // Ignore malformed legacy payloads; they cannot prove a duplicate.
      }
    }
    if (rows.length < 250) return null
  }
}

async function body(request) {
  if (!request.body) throw new Error("Missing request")
  const reader = request.body.getReader()
  const parts = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.length
    if (length > 4096) {
      await reader.cancel()
      throw new Error("Request too large")
    }
    parts.push(value)
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"))
}

// Origin, session and vault access. The vault is one of the session wallet's
// own vaults, checked on chain; a request can name it but never choose an owner.
async function authorize(request, state, config, write, vault = null) {
  requireOrigin(request, config, { write })
  return authorizeVaultAccess({ request, state, config, vault })
}

// Once a relayed transaction is final, replace its gas reservation with the
// gas it used. Failure here never changes the payment result.
async function settleGasFor(env, client, config, row) {
  if (!row.gas_reserved_wei || row.gas_spent_wei || !row.tx_hash) return
  try {
    const receipt = await client.getTransactionReceipt({ hash: row.tx_hash })
    await settleTenantGas(env.GUARDIAN_IDENTITY_DB, {
      chainId: config.chainId,
      operationId: row.operation_id,
      owner: row.owner_address,
      spentWei: receipt.gasUsed * receipt.effectiveGasPrice,
    })
  } catch {
    // Settled on a later status read.
  }
}

// The block a vault's mandates can start at: its creation block.
export async function vaultStartBlock(db, chainId, access) {
  if (access.tenant.source === "legacy")
    return access.platform.legacy.createdBlock
  const row = await db
    .prepare(
      "SELECT created_block FROM tenant_vaults WHERE chain_id = ? AND vault_address = ?"
    )
    .bind(chainId, access.vault.toLowerCase())
    .first()
  if (!row) throw new Error("Vault record unavailable")
  return Number(row.created_block)
}

export async function mandatesForAccess(db, config, access) {
  return currentMandates({
    client: access.client,
    db,
    chainId: config.chainId,
    passportRegistry: access.deployment.passportRegistry,
    vault: access.vault,
    fromBlock: await vaultStartBlock(db, config.chainId, access),
    confirmations: config.confirmations || 1,
  })
}

// What a user-managed agent signs: the exact EIP-712 intent the app prepared.
// The agent returns the signature to POST /api/agent/payment-signatures.
export function awaitingAgentSignature(row, chainId, vault) {
  const intent = JSON.parse(row.intent_json)
  return {
    ...view(row),
    status: "awaiting-agent-signature",
    agentId: String(intent.agentId),
    typedData: {
      domain: {
        name: "GuardianVault",
        version: "1",
        chainId,
        verifyingContract: vault,
      },
      types: paymentIntentTypes,
      primaryType: "PaymentIntent",
      message: intent,
    },
  }
}

// A stored operation belongs to one vault. Rows from before vaults were
// recorded belong to the legacy vault.
function inVault(row, access) {
  return row.vault_address
    ? row.vault_address.toLowerCase() === access.vault.toLowerCase() &&
        Number(row.chain_id) === access.deployment.chainId
    : access.tenant.source === "legacy"
}
async function worker(binding, token, path, operationId, owner) {
  if (!binding?.fetch || !token)
    throw new Error("Private payment service unavailable")
  const response = await binding.fetch("https://guardian.internal" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ operationId, owner }),
  })
  if (!response.ok) throw new Error("Private payment service unavailable")
  return response.json()
}

// One D1 statement enforces the daily cap even under concurrent requests.
// With a `scope` (the multi-tenant path) the cap and the stored row are per
// vault; the legacy vault also counts rows written before vaults were recorded.
export async function insertOperation(
  db,
  proposal,
  owner,
  payloadHash,
  limit,
  now,
  scope = null
) {
  const utcStart = new Date(now)
  utcStart.setUTCHours(0, 0, 0, 0)
  if (!scope)
    return db
      .prepare(
        `INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at)
    SELECT ?,?,?,'queued',?,? WHERE (SELECT COUNT(*) FROM payment_operations WHERE owner_address=? AND created_at>=?) < ?
    ON CONFLICT(operation_id,owner_address) DO NOTHING`
      )
      .run(
        proposal.operationId,
        owner,
        payloadHash,
        now,
        now,
        owner,
        utcStart.getTime(),
        limit
      )
  const vault = scope.vault.toLowerCase()
  const cap = `(SELECT COUNT(*) FROM payment_operations WHERE owner_address=? AND created_at>=? AND ((chain_id=? AND vault_address=?) OR (vault_address IS NULL AND ?=1))) < ?`
  const capArgs = [
    owner,
    utcStart.getTime(),
    scope.chainId,
    vault,
    scope.legacy ? 1 : 0,
    limit,
  ]
  const canonicalKey = scope.canonicalInvoiceKey ?? scope.invoiceKey
  if (!scope.invoiceKey)
    return db
      .prepare(
        `INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address)
    SELECT ?,?,?,'queued',?,?,?,? WHERE ${cap}
    ON CONFLICT(operation_id,owner_address) DO NOTHING`
      )
      .run(
        proposal.operationId,
        owner,
        payloadHash,
        now,
        now,
        scope.chainId,
        vault,
        ...capArgs
      )
  // Both keys are checked atomically. invoice_key preserves duplicate checks
  // for operations written before separator folding was introduced.
  return db
    .prepare(
      `INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,chain_id,vault_address,invoice_key,canonical_invoice_key)
    SELECT ?,?,?,'queued',?,?,?,?,?,? WHERE ${cap}
    AND NOT EXISTS (SELECT 1 FROM payment_operations WHERE (invoice_key=? OR canonical_invoice_key=?) AND NOT ${RELEASED_INVOICE})
    ON CONFLICT(operation_id,owner_address) DO NOTHING`
    )
    .run(
      proposal.operationId,
      owner,
      payloadHash,
      now,
      now,
      scope.chainId,
      vault,
      scope.invoiceKey,
      canonicalKey,
      ...capArgs,
      scope.invoiceKey,
      canonicalKey,
      ...releasedArgs(scope.legacy, now)
    )
}

// `preauthorized` is used by the agent request route: the agent's signature,
// not an owner session, authorized `access` and `proposal`.
export async function postCloudflarePayment(
  request,
  state,
  config,
  preauthorized = null
) {
  const db = state.db
  let operationId, ownerKey, token
  let phase = "authorize"
  try {
    await requirePaymentsOpen(state.env.GUARDIAN_IDENTITY_DB)
    let proposal, access
    if (preauthorized) {
      proposal = validate(preauthorized.proposal)
      access = preauthorized.access
    } else {
      requireOrigin(request, config, { write: true })
      if (!(await sessionWallet(request, state.env.GUARDIAN_IDENTITY_DB)))
        throw new AccessError(401, "Owner session required")
      phase = "validate"
      proposal = validate(await body(request))
      phase = "authorize"
      access = await authorize(
        request,
        state,
        config,
        true,
        requestedVault(request)
      )
    }
    const { owner, deployment, client } = access
    phase = "validate"
    operationId = proposal.operationId
    ownerKey = owner.toLowerCase()
    const payloadHash = proposalPayloadHash(proposal)
    const limit = Number(
      state.env.GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY || 10
    )
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Invalid limit")
    phase = "record"
    const legacy = access.tenant.source === "legacy"
    // A new payment must name its invoice, so a second operationId for the
    // same invoice is refused below. Without a reference the request only
    // continues an operation recorded before references were required.
    if (
      proposal.invoiceReference === undefined &&
      !(await db
        .prepare(
          "SELECT 1 AS found FROM payment_operations WHERE operation_id=? AND owner_address=?"
        )
        .get(operationId, ownerKey))
    )
      throw new ProposalRejected(INVOICE_REFERENCE_REQUIRED)
    const invoiceScope =
      proposal.invoiceReference === undefined
        ? null
        : {
            chainId: config.chainId,
            vault: access.vault,
            payeeId: proposal.payeeId,
            invoiceReference: proposal.invoiceReference,
          }
    const key = invoiceScope ? invoiceKey(invoiceScope) : null
    const canonicalKey = invoiceScope ? canonicalInvoiceKey(invoiceScope) : null
    const recordedAt = Date.now()
    const existingOperation = await db
      .prepare(
        "SELECT operation_id FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId, ownerKey)
    const invoiceScopeWithOwner = invoiceScope
      ? { ...invoiceScope, owner: ownerKey }
      : null
    if (key && !existingOperation) {
      const holder = await invoiceHolder(db, key, {
        canonicalKey,
        legacy,
        now: recordedAt,
        scope: invoiceScopeWithOwner,
      })
      if (holder)
        return json(
          {
            error: `This invoice reference is already used for this supplier by operation ${holder.operation_id} (status: ${holder.status}). Check that payment's status instead of paying again.`,
            code: "DUPLICATE_INVOICE",
            existingOperationId: holder.operation_id,
            existingStatus: holder.status,
          },
          409
        )
    }
    await insertOperation(
      db,
      proposal,
      ownerKey,
      payloadHash,
      limit,
      recordedAt,
      {
        chainId: config.chainId,
        vault: access.vault,
        legacy,
        invoiceKey: key,
        canonicalInvoiceKey: canonicalKey,
      }
    )
    let row = await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId, ownerKey)
    if (!row) {
      // A retry of an existing operationId found its row above. Without one,
      // the insert was refused by the invoice check or by the daily cap.
      const holder = key
        ? await invoiceHolder(db, key, {
            canonicalKey,
            legacy,
            now: recordedAt,
            scope: invoiceScopeWithOwner,
          })
        : null
      if (holder)
        return json(
          {
            error: `This invoice reference is already used for this supplier by operation ${holder.operation_id} (status: ${holder.status}). Check that payment's status instead of paying again.`,
            code: "DUPLICATE_INVOICE",
            existingOperationId: holder.operation_id,
            existingStatus: holder.status,
          },
          409
        )
      return json(
        { error: "The daily payment operation limit has been reached." },
        429
      )
    }
    if (!inVault(row, access))
      return json({ error: "Operation ID was used for another vault." }, 409)
    row = await expireSignedUnbroadcast({
      db,
      row,
      client,
      vault: deployment.vault,
    })
    if (
      row.status === "signing-requested" &&
      !row.signature &&
      access.tenant.source !== "legacy" &&
      row.payload_hash === payloadHash
    ) {
      // Past its deadline the intent can never be signed and paid: the
      // operation ends as expired-unsigned and is returned as final below.
      row = await expireIfUnsigned({
        db,
        row,
        client,
        vault: deployment.vault,
      })
      if (row.status === "signing-requested")
        return json(
          awaitingAgentSignature(row, config.chainId, deployment.vault),
          202
        )
    }
    if (row.payload_hash !== payloadHash)
      return json({ error: "Operation ID was used with different input." }, 409)
    if (
      [
        "confirmed-executed",
        "confirmed-denied",
        "held",
        "held-expired-unclosed",
        "held-declined",
        "held-expired",
        "expired-unsigned",
        "expired-signed",
        "reverted",
        "replaced",
        "failed",
        "ambiguous",
        "cancelled",
        "cancelling",
      ].includes(row.status) ||
      (row.tx_hash &&
        !["submission-unknown", "dropped", "orphaned"].includes(row.status))
    )
      return json(view(row))
    token = randomUUID()
    const now = Date.now()
    // The token fences a request that stalls past its lease before preparing an intent.
    const claim = await db
      .prepare(
        `UPDATE payment_operations SET status=CASE WHEN intent_json IS NOT NULL AND signature IS NOT NULL THEN 'relaying' ELSE 'processing' END,processing_token=?,updated_at=?
      WHERE operation_id=? AND owner_address=? AND (status='queued' OR status IN ('signed','submission-unknown','dropped','orphaned') OR (status IN ('processing','signing-requested','relaying') AND updated_at<?)) RETURNING *`
      )
      .get(token, now, operationId, ownerKey, now - 120000)
    if (!claim) return json(view(row), 202)
    row = claim
    if (row.status === "processing") {
      phase = "prepare"
      const block = await client.getBlock({ blockTag: "latest" })
      if (block.number === null || !block.hash)
        throw new Error("Chain snapshot unavailable")
      const read = (functionName) =>
        client.readContract({
          address: deployment.vault,
          abi: vaultAbi,
          functionName,
          blockNumber: block.number,
        })
      const [vaultOwner, passport, asset, frozen, policy] = await Promise.all(
        [
          "owner",
          "passportRegistry",
          "supportedAsset",
          "frozen",
          "policyVersion",
        ].map(read)
      )
      if (
        getAddress(vaultOwner) !== owner ||
        getAddress(passport) !== deployment.passportRegistry ||
        frozen
      )
        throw new Error("Vault unavailable")
      // The vault's selected agent. Only the legacy vault may fall back to the
      // owner-wide setting and the configured agent ID from before vaults.
      const agentRow = await db
        .prepare(
          "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'"
        )
        .get(owner)
      const agentId = await agentForVault(state.env.GUARDIAN_IDENTITY_DB, {
        chainId: config.chainId,
        vault: deployment.vault,
        source: access.tenant.source,
        legacyAgentId: agentRow?.setting_value || state.env.GUARDIAN_AGENT_ID,
      })
      const max = state.env.GUARDIAN_PAYMENT_MAX_BASE_UNITS
      if (!/^[1-9][0-9]*$/.test(agentId || "") || !/^\d+$/.test(max || ""))
        throw new Error("Payment configuration unavailable")
      const [mandate, payee] = await Promise.all([
        client.readContract({
          address: deployment.passportRegistry,
          abi: passportAbi,
          functionName: "getMandate",
          args: [BigInt(agentId)],
          blockNumber: block.number,
        }),
        client.readContract({
          address: deployment.vault,
          abi: vaultAbi,
          functionName: "approvedPayees",
          args: [proposal.payeeId],
          blockNumber: block.number,
        }),
      ])
      if (
        getAddress(mandate.owner) !== owner ||
        getAddress(mandate.vault) !== deployment.vault
      )
        throw new Error("Mandate mismatch")
      // One active mandate per vault: refuse while any other is active.
      const listed = await mandatesForAccess(
        state.env.GUARDIAN_IDENTITY_DB,
        config,
        access
      )
      requireOnlyActive(listed, agentId)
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
      if (amount <= 0n || amount > BigInt(max))
        throw new Error("Amount outside configured limit")
      const intent = {
        agentId: BigInt(agentId),
        agentSigner: getAddress(mandate.signer),
        asset: getAddress(asset),
        payeeId: proposal.payeeId,
        payeeVersion: BigInt(payee[1]),
        proposedRecipient: proposal.proposedRecipient,
        amount,
        nonce: BigInt("0x" + randomBytes(32).toString("hex")),
        deadline: block.timestamp + 600n,
        policyVersion: BigInt(policy),
        purposeHash: keccak256(stringToHex(proposal.purpose)),
      }
      const digest = paymentIntentDigest(
        config.chainId,
        deployment.vault,
        intent
      )
      if (
        (await client.getBlock({ blockNumber: block.number })).hash !==
        block.hash
      )
        throw new Error("Chain reorganized")
      const prepared = await db
        .prepare(
          "UPDATE payment_operations SET status='signing-requested',request_hash=?,prepared_block=?,prepared_block_hash=?,intent_json=?,payload_json=?,agent_id=?,updated_at=? WHERE operation_id=? AND owner_address=? AND status='processing' AND processing_token=? RETURNING operation_id"
        )
        .get(
          digest,
          Number(block.number),
          block.hash,
          serialise(intent),
          JSON.stringify(proposal),
          agentId,
          Date.now(),
          operationId,
          ownerKey,
          token
        )
      if (!prepared)
        return json(
          { error: "Operation lease expired. Check its status." },
          409
        )
      // Tenants sign with their own agent key (D2). The hosted signer holds
      // only the legacy agent key, so a factory vault waits for the agent.
      if (access.tenant.source !== "legacy")
        return json(
          awaitingAgentSignature(
            await db
              .prepare(
                "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
              )
              .get(operationId, ownerKey),
            config.chainId,
            deployment.vault
          ),
          202
        )
      phase = "sign"
      await worker(
        state.env.GUARDIAN_SIGNER,
        state.env.GUARDIAN_SIGNER_SERVICE_TOKEN,
        "/sign",
        operationId,
        owner
      )
      const signed = await db
        .prepare(
          "UPDATE payment_operations SET status='relaying',updated_at=? WHERE operation_id=? AND owner_address=? AND status='signed' AND processing_token=? AND signature IS NOT NULL RETURNING operation_id"
        )
        .get(Date.now(), operationId, ownerKey, token)
      if (!signed) throw new Error("Signer did not persist the operation")
    }
    phase = "relay"
    await settleMinedRelays({
      env: state.env,
      client,
      chainId: config.chainId,
      confirmations: config.confirmations || 1,
      owner,
      vault: deployment.vault,
    })
    const relayed = await worker(
      state.env.GUARDIAN_RELAYER,
      state.env.GUARDIAN_RELAYER_SERVICE_TOKEN,
      "/relay",
      operationId,
      owner
    )
    await db
      .prepare(
        "UPDATE payment_operations SET status=?,tx_hash=COALESCE(?,tx_hash),relayer_nonce=COALESCE(?,relayer_nonce),updated_at=? WHERE operation_id=? AND owner_address=? AND processing_token=? AND status IN ('relaying','submission-unknown')"
      )
      .run(
        relayed.status,
        relayed.transactionHash || null,
        relayed.nonce || null,
        Date.now(),
        operationId,
        ownerKey,
        token
      )
    const updated = await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId, ownerKey)
    return json(view(updated))
  } catch (error) {
    if (error instanceof AccessError)
      return json({ error: error.message }, error.status)
    if (error instanceof ProposalRejected) {
      console.error("Guardian payment rejected:", phase, "invoice reference")
      return json(
        { error: error.message, code: "INVALID_INVOICE_REFERENCE" },
        400
      )
    }
    if (error instanceof PaymentsPaused)
      return json({ error: error.message }, 503)
    if (error instanceof MandateConflict) {
      if (operationId && ownerKey && token)
        await db
          .prepare(
            "UPDATE payment_operations SET status='failed',status_detail=?,updated_at=? WHERE operation_id=? AND owner_address=? AND processing_token=? AND status='processing'"
          )
          .run("mandate-conflict", Date.now(), operationId, ownerKey, token)
          .catch(() => {})
      return json({ error: error.message, activeMandates: error.mandates }, 409)
    }
    const known = [
      "Origin rejected",
      "Session required",
      "Invalid proposal",
      "Request too large",
      "Missing request",
      "Private payment service unavailable",
    ]
    const cause = known.includes(error?.message) ? error.message : "unavailable"
    console.error("Guardian payment rejected:", phase, cause)
    if (operationId && ownerKey && token)
      try {
        await db
          .prepare(
            "UPDATE payment_operations SET status=CASE WHEN signed_raw_tx IS NOT NULL OR relayer_nonce IS NOT NULL THEN 'submission-unknown' WHEN signature IS NOT NULL THEN 'signed' ELSE 'failed' END,updated_at=? WHERE operation_id=? AND owner_address=? AND processing_token=? AND status IN ('processing','signing-requested','signed','relaying')"
          )
          .run(Date.now(), operationId, ownerKey, token)
      } catch {}
    return json(
      {
        error:
          error?.message === "Session required"
            ? "Connect the configured vault owner wallet to continue."
            : error?.message === "Invalid proposal"
              ? "Check the payee ID, recipient, amount, payment purpose, and invoice reference."
              : "Payment request could not be completed. Check operation status before creating another request.",
      },
      error?.message === "Session required" ? 401 : 400
    )
  }
}

// `agentScope` ({ access, operationId, agentId }) is the agent API's path: the
// vault access comes from a checked agent credential instead of an owner
// session, and only that agent's operations are visible.
export async function getCloudflarePayment(
  request,
  state,
  config,
  agentScope = null
) {
  try {
    const access =
      agentScope?.access ||
      (await authorize(request, state, config, false, requestedVault(request)))
    const { owner, deployment, client } = access
    const operationId = agentScope
      ? agentScope.operationId
      : new URL(request.url).searchParams.get("operationId")
    if (!operationId || !/^[0-9a-f-]{36}$/i.test(operationId))
      return json({ error: "Invalid operation ID" }, 400)
    let row = await state.db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId.toLowerCase(), owner.toLowerCase())
    if (
      !row ||
      !inVault(row, access) ||
      (agentScope && String(row.agent_id) !== String(agentScope.agentId))
    )
      return json({ error: "Operation not found" }, 404)
    let versions = {}
    if (row.request_hash) {
      row = await recoverByRequestHash({
        db: state.db,
        row,
        client,
        deployment,
        chainId: config.chainId,
      })
      row = await reconcileRelayerNonce({
        db: state.db,
        row,
        client,
        deployment,
        chainId: config.chainId,
      })
      // A prepared payment the agent never signed ends at its deadline
      // instead of waiting for a signature forever.
      row = await expireIfUnsigned({
        db: state.db,
        row,
        client,
        vault: deployment.vault,
      })
      row = await expireSignedUnbroadcast({
        db: state.db,
        row,
        client,
        vault: deployment.vault,
      })
      if (
        row.tx_hash &&
        ![
          "replaced",
          "dropped",
          "ambiguous",
          "cancelling",
          "cancelled",
        ].includes(row.status)
      ) {
        const result = await readPaymentReceipt(
          client,
          deployment,
          row.tx_hash,
          config.confirmations
        )
        if (
          result.status === "held" &&
          result.requestHash?.toLowerCase() === row.request_hash.toLowerCase()
        ) {
          // The request transaction held the payment. Track how the owner's
          // review ends, so the operation never stays "submitted" forever. A
          // paid hold records the finalizeHeld transaction that paid it.
          const next = await heldOutcome(client, deployment, {
            requestHash: row.request_hash,
            heldBlock: result.transaction.blockNumber,
            settlementTxHash: row.settlement_tx_hash,
            confirmations: config.confirmations,
          }).catch(() => null)
          if (
            !next ||
            (row.status === "confirmed-executed" &&
              !row.settlement_tx_hash &&
              next.status !== "confirmed-executed")
          ) {
            return json({
              ...view(row),
              statusDetail:
                "Current hold settlement evidence is temporarily unavailable. The last recorded status is shown.",
            })
          }
          const source =
            next.movementSource === "native-transaction-trace"
              ? "native-call-trace"
              : next.movementSource || "confirmed-held-no-transfer"
          await state.db
            .prepare(
              "UPDATE payment_operations SET status=?,decision=?,reason_code=NULL,movement_source=?,settlement_tx_hash=CASE WHEN ?=1 THEN NULL ELSE COALESCE(?,settlement_tx_hash) END,updated_at=? WHERE operation_id=? AND owner_address=? AND status=? AND updated_at=?"
            )
            .run(
              next.status,
              next.decision,
              source,
              next.clearSettlement ? 1 : 0,
              next.settlementTxHash ?? null,
              Date.now(),
              row.operation_id,
              row.owner_address,
              row.status,
              row.updated_at
            )
          await settleGasFor(state.env, client, config, row)
        } else if (
          ["confirmed-executed", "confirmed-denied"].includes(result.status) &&
          result.requestHash?.toLowerCase() === row.request_hash.toLowerCase()
        ) {
          versions = {
            signedPayeeVersion: result.intent.payeeVersion,
            decisionPayeeVersion: result.decisionContext.payeeVersion,
          }
          const source =
            result.movement.source === "confirmed-denial-no-transfer"
              ? "payment-denied-no-transfer"
              : result.movement.source === "native-transaction-trace"
                ? "native-call-trace"
                : result.movement.source
          await state.db
            .prepare(
              "UPDATE payment_operations SET status=?,decision=?,reason_code=?,movement_source=?,updated_at=? WHERE operation_id=? AND owner_address=?"
            )
            .run(
              result.status,
              result.decision,
              result.reasonCode,
              source,
              Date.now(),
              row.operation_id,
              row.owner_address
            )
          await settleGasFor(state.env, client, config, row)
        } else if (
          ["orphaned", "confirming", "reverted"].includes(result.status)
        ) {
          if (result.status === "reverted")
            await settleGasFor(state.env, client, config, row)
          await state.db
            .prepare(
              "UPDATE payment_operations SET status=?,updated_at=? WHERE operation_id=? AND owner_address=?"
            )
            .run(result.status, Date.now(), row.operation_id, row.owner_address)
        }
      }
    }
    row = await state.db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId.toLowerCase(), owner.toLowerCase())
    return json({
      ...view(row),
      ...versions,
      ...(agentScope && row.status === "signed" && row.payload_json
        ? { payment: JSON.parse(row.payload_json) }
        : {}),
    })
  } catch (error) {
    if (error instanceof AccessError)
      return json({ error: error.message }, error.status)
    return json(
      {
        error:
          error?.message === "Session required"
            ? "Connect the configured vault owner wallet to continue."
            : "Payment status unavailable.",
      },
      error?.message === "Session required" ? 401 : 400
    )
  }
}
