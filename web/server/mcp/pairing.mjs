import { createHash, randomBytes, randomUUID } from "node:crypto"
import { getAddress, isAddress, verifyMessage } from "viem"
import { clientBudgetKey } from "../client-key.mjs"
import { consumeBudget } from "../identity/lookup-budget.mjs"
import {
  CredentialError,
  MAX_ACTIVE_PER_VAULT,
  hashToken,
  parseScopes,
} from "../agents/credentials.mjs"
import { AccessError, requireOrigin, sessionWallet } from "../vaults/access.mjs"
import { activeOf } from "../vaults/mandates.mjs"
import { defaultChain } from "./chain.mjs"

// Browser pairing for the local Guardian MCP (plan/MCP-LOGIN.md, phase 3;
// plan/MCP-LOGIN-PHASE3-4-CONTRACT.md). The wire shapes are the ones
// packages/guardian-agent-mcp/src/pairing.mjs expects.
//
//   start     the local process registers its public signer address
//   attempt   the owner's browser looks the attempt up by its human code
//   decision  the owner approves (one vault, scopes, days) or denies
//   exchange  the local process proves it holds the signer key and receives
//             exactly one credential
//   connection / disconnect  the credential reports and ends itself
//
// Secrets: the device code, the human code and the credential never appear in
// a log line or an error body. Only SHA-256 digests of the codes are stored,
// and only the hash of the credential, as everywhere else.

export const PAIRING_FLAG = "GUARDIAN_MCP_PAIRING"
export const ATTEMPT_MS = 10 * 60_000
export const CHALLENGE_MS = 2 * 60_000
export const POLL_SECONDS = 5
const MAX_POLL_SECONDS = 60
const MAX_POLLS = 600
const MAX_LIVE_ATTEMPTS = 1000
const HUMAN_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/
const HUMAN_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/
const TOKEN = /^gak_[A-Za-z0-9_-]{43}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DAY = 86_400_000
const MAX_LABEL = 64

// Per-minute budgets. Polling is cheap but bounded; wrong codes are scarce.
const LIMITS = {
  start: 10,
  exchange: 120,
  badCode: 10,
  lookup: 20,
  lookupNetwork: 60,
  decision: 20,
  agentNetwork: 30,
}

class Failure extends Error {
  constructor(status, code, message, extra = {}) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex")
const humanDigest = (code) => sha256(`guardian-mcp-human-code:${code}`)
const deviceDigest = (code) => sha256(`guardian-mcp-device-code:${code}`)

export function pairingEnabled(env) {
  return env?.[PAIRING_FLAG] === "enabled"
}

function reply(body, status = 200, headers = {}) {
  const payload =
    status >= 400 && body && !body.code ? { ...body, code: "error" } : body
  return Response.json(payload, {
    status,
    headers: { "Cache-Control": "no-store, private", ...headers },
  })
}

function failureResponse(error) {
  const body = { error: error.message, code: error.code, ...error.extra }
  const headers =
    error.status === 429 && error.extra.retryAfter !== undefined
      ? { "Retry-After": String(error.extra.retryAfter) }
      : {}
  return reply(body, error.status, headers)
}

const OWNER_CODES = {
  400: "invalid_request",
  401: "owner_session_required",
  403: "forbidden",
  503: "unavailable",
}

// Every handler runs inside this: flag, error mapping, no secrets in logs.
async function guarded(context, work, { flag = true } = {}) {
  try {
    if (flag && !pairingEnabled(context.env))
      throw new Failure(404, "pairing_unavailable", "Not available")
    return await work({
      db: context.env.GUARDIAN_IDENTITY_DB,
      env: context.env,
      config: context.config,
      request: context.request,
      now: context.now ?? Date.now(),
      random: context.randomBytes ?? randomBytes,
      chain: context.chain ?? defaultChain,
      client: context.client,
    })
  } catch (error) {
    if (error instanceof Failure) return failureResponse(error)
    if (error instanceof CredentialError)
      return reply({ error: error.message, code: error.code }, error.status)
    if (error instanceof AccessError)
      return reply(
        {
          error: error.message,
          code: OWNER_CODES[error.status] || "error",
        },
        error.status
      )
    console.error("MCP pairing failed:", error?.name || "unknown")
    return reply(
      { error: "Guardian is unavailable. Retry later.", code: "unavailable" },
      503
    )
  }
}

async function readJson(request, limit) {
  const text = await request.text()
  if (text.length > limit)
    throw new Failure(413, "too_large", "Request too large")
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Failure(400, "invalid_request", "Invalid JSON")
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Failure(400, "invalid_request", "A JSON object is required")
  return value
}

async function limit(db, key, now, max) {
  if (await consumeBudget(db, key, now, max)) return
  const retryAfter = Math.max(1, Math.ceil((60_000 - (now % 60_000)) / 1000))
  throw new Failure(
    429,
    "rate_limited",
    "Too many requests. Try again shortly.",
    {
      retryAfter,
    }
  )
}

const networkLimit = (db, request, now, name, max) =>
  limit(db, clientBudgetKey(request, name), now, max)

// ---- start -----------------------------------------------------------------

// Removes control and formatting characters, collapses whitespace and keeps
// at most 64 characters (the same rule the client applies).
export function cleanDeviceLabel(value) {
  const cleaned = String(value)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
  return (
    Array.from(cleaned).slice(0, MAX_LABEL).join("").trim() || "Guardian MCP"
  )
}

function newHumanCode(random) {
  let code = ""
  // 248 = 8 * 31: bytes at or above it are skipped so every symbol is equally likely.
  while (code.length < 8)
    for (const byte of random(16))
      if (byte < 248 && code.length < 8)
        code += HUMAN_ALPHABET[byte % HUMAN_ALPHABET.length]
  return code
}

export const formatHumanCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`

function normalizeHumanCode(value) {
  if (typeof value !== "string" || value.length > 32) return null
  const code = value.toUpperCase().replace(/[\s-]/g, "")
  return HUMAN_CODE.test(code) ? code : null
}

// POST /api/mcp/pair/start
export function startPairing(context) {
  return guarded(context, async ({ db, config, request, now, random }) => {
    await networkLimit(db, request, now, "mcp-start", LIMITS.start)
    const body = await readJson(request, 2048)
    if (
      typeof body.signer !== "string" ||
      !isAddress(body.signer, { strict: false })
    )
      throw new Failure(400, "invalid_request", "A signer address is required")
    if (body.deviceLabel !== undefined && typeof body.deviceLabel !== "string")
      throw new Failure(400, "invalid_request", "deviceLabel must be text")
    const signer = getAddress(body.signer)
    const label = cleanDeviceLabel(body.deviceLabel ?? "")
    const asked = parseScopes(body.scopes)
    // Status is always part of a pairing, so the agent can reconcile results.
    const requested = parseScopes([...asked, "status"])
    const expiresAt = now + ATTEMPT_MS

    for (let tries = 0; tries < 5; tries++) {
      const deviceCode = random(32).toString("base64url")
      const humanCode = newHumanCode(random)
      let results
      try {
        results = await db.batch([
          // start is unauthenticated: it must never cancel another attempt or
          // revoke a credential, or anyone who knows a signer address (public
          // on chain) could disrupt that owner's login. An older credential is
          // superseded only after a signed exchange, below.
          db
            .prepare(
              "INSERT INTO mcp_pairing_attempts (attempt_id, device_code_hash, human_code_hash, signer_address, device_label, scopes, chain_id, status, created_at, expires_at, interval_seconds) " +
                "SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ? " +
                "WHERE (SELECT count(*) FROM mcp_pairing_attempts WHERE status IN ('pending', 'approved') AND expires_at > ?) < ?"
            )
            .bind(
              randomUUID(),
              deviceDigest(deviceCode),
              humanDigest(humanCode),
              signer.toLowerCase(),
              label,
              requested.join(","),
              config.chainId,
              now,
              expiresAt,
              POLL_SECONDS,
              now,
              MAX_LIVE_ATTEMPTS
            ),
        ])
      } catch (error) {
        // A code collided with a stored digest; nothing was applied. Try new codes.
        if (/UNIQUE|constraint/i.test(String(error?.message))) continue
        throw error
      }
      if (results[0].meta.changes !== 1)
        throw new Failure(
          503,
          "busy",
          "Too many pairing requests are open. Try again shortly."
        )
      const url = new URL("/connect/mcp", config.origin)
      url.searchParams.set("code", formatHumanCode(humanCode))
      return reply({
        deviceCode,
        humanCode: formatHumanCode(humanCode),
        verificationUrl: url.toString(),
        expiresAt: new Date(expiresAt).toISOString(),
        intervalSeconds: POLL_SECONDS,
      })
    }
    throw new Failure(
      503,
      "busy",
      "Could not create a pairing code. Try again."
    )
  })
}

// ---- owner: look up an attempt --------------------------------------------

const notFound = () =>
  new Failure(404, "not_found", "No pairing request matches this code")

async function ownerSession(db, request, now) {
  const wallet = await sessionWallet(request, db, now)
  if (!wallet) throw new AccessError(401, "Owner session required")
  return wallet
}

const attemptView = (row) => ({
  attemptId: row.attempt_id,
  humanCode: null,
  signer: getAddress(row.signer_address),
  deviceLabel: row.device_label,
  requestedScopes: row.scopes.split(","),
  expiresAt: new Date(Number(row.expires_at)).toISOString(),
  status: row.status,
})

// GET /api/owner/mcp/attempt?code=XXXX-XXXX. Read only: looking never changes
// the attempt. An unknown, malformed, cancelled or expired code gets the same
// answer.
export function ownerAttempt(context) {
  return guarded(context, async ({ db, config, request, now }) => {
    requireOrigin(request, config, { write: false })
    await networkLimit(db, request, now, "mcp-owner-ip", LIMITS.lookupNetwork)
    const wallet = await ownerSession(db, request, now)
    await limit(
      db,
      `mcp-lookup:${sha256(wallet.toLowerCase())}`,
      now,
      LIMITS.lookup
    )
    const code = normalizeHumanCode(
      new URL(request.url).searchParams.get("code")
    )
    if (!code) throw notFound()
    const row = await db
      .prepare("SELECT * FROM mcp_pairing_attempts WHERE human_code_hash = ?")
      .bind(humanDigest(code))
      .first()
    if (
      !row ||
      row.chain_id !== config.chainId ||
      Number(row.expires_at) <= now ||
      row.status === "cancelled"
    )
      throw notFound()
    return reply({ ...attemptView(row), humanCode: formatHumanCode(code) })
  })
}

// ---- mandate rules shared by the decision and the exchange -----------------

// The vault must have exactly one active mandate, held by the attempt's
// signer, and that agent must be the vault's selected agent. Returns it.
function requireMandate(state, signer) {
  if (!state)
    throw new Failure(
      409,
      "mandate_inactive",
      "The vault is no longer available to this owner"
    )
  if (state.legacy)
    throw new Failure(
      403,
      "legacy_vault",
      "The original vault uses Guardian's hosted signer and cannot be paired with a local agent"
    )
  if (state.gap)
    throw new Failure(409, "mandate_unavailable", state.gap.message)
  const active = activeOf(state.mandates)
  if (active.length === 0)
    throw new Failure(
      409,
      "no_active_mandate",
      "This vault has no active agent mandate"
    )
  if (active.length > 1)
    throw new Failure(
      409,
      "mandate_conflict",
      "More than one mandate is active for this vault. Revoke the extras first."
    )
  const [mandate] = active
  if (getAddress(mandate.signer) !== getAddress(signer))
    throw new Failure(
      409,
      "signer_mismatch",
      "The vault's active agent uses a different signer than this device"
    )
  if (!state.selected || state.selected.agentId !== mandate.agentId)
    throw new Failure(
      409,
      "agent_not_selected",
      "The vault's active agent is not its selected agent"
    )
  return mandate
}

// ---- owner: decision -------------------------------------------------------

// POST /api/owner/mcp/decision
export function ownerDecision(context) {
  return guarded(
    context,
    async ({ db, env, config, request, now, chain, client }) => {
      requireOrigin(request, config, { write: true })
      await networkLimit(db, request, now, "mcp-owner-ip", LIMITS.lookupNetwork)
      const wallet = await ownerSession(db, request, now)
      await limit(
        db,
        `mcp-decision:${sha256(wallet.toLowerCase())}`,
        now,
        LIMITS.decision
      )
      const body = await readJson(request, 4096)
      if (typeof body.attemptId !== "string" || !UUID.test(body.attemptId))
        throw new Failure(400, "invalid_request", "attemptId is required")
      if (body.decision !== "approve" && body.decision !== "deny")
        throw new Failure(
          400,
          "invalid_request",
          "decision must be approve or deny"
        )
      const row = await db
        .prepare("SELECT * FROM mcp_pairing_attempts WHERE attempt_id = ?")
        .bind(body.attemptId)
        .first()
      if (!row || row.chain_id !== config.chainId) throw notFound()
      if (Number(row.expires_at) <= now || row.status === "cancelled")
        throw new Failure(
          409,
          "attempt_expired",
          "This pairing request has expired"
        )
      if (row.status !== "pending")
        throw new Failure(
          409,
          "already_decided",
          "This pairing request was already decided"
        )

      if (body.decision === "deny") {
        const denied = await db
          .prepare(
            "UPDATE mcp_pairing_attempts SET status = 'denied', decided_at = ?, owner_address = ? WHERE attempt_id = ? AND status = 'pending' AND expires_at > ?"
          )
          .bind(now, wallet.toLowerCase(), row.attempt_id, now)
          .run()
        if (denied.meta.changes !== 1)
          throw new Failure(
            409,
            "already_decided",
            "This pairing request was already decided"
          )
        return reply({ attemptId: row.attempt_id, status: "denied" })
      }

      if (
        typeof body.vault !== "string" ||
        !isAddress(body.vault, { strict: false })
      )
        throw new Failure(400, "invalid_request", "A vault address is required")
      const days = body.days
      if (!Number.isInteger(days) || days < 1 || days > 30)
        throw new Failure(
          400,
          "invalid_request",
          "days must be a whole number from 1 to 30"
        )
      const granted = parseScopes([
        ...(Array.isArray(body.scopes) ? body.scopes : []),
        "status",
      ])
      const requested = row.scopes.split(",")
      if (granted.some((scope) => !requested.includes(scope)))
        throw new Failure(
          400,
          "scope_expansion",
          "The owner may reduce the requested permissions but never add to them"
        )
      // Ownership first: authorizeVaultAccess ties the session wallet to this vault.
      const state = await chain.ownerState({
        request,
        env,
        config,
        client,
        vault: getAddress(body.vault),
      })
      if (state.owner !== wallet)
        throw new Failure(
          403,
          "forbidden",
          "Vault not available to this wallet"
        )
      const mandate = requireMandate(state, row.signer_address)
      const approved = await db
        .prepare(
          "UPDATE mcp_pairing_attempts SET status = 'approved', vault_address = ?, owner_address = ?, agent_id = ?, approved_scopes = ?, approved_days = ?, decided_at = ? " +
            "WHERE attempt_id = ? AND status = 'pending' AND expires_at > ?"
        )
        .bind(
          state.vault.toLowerCase(),
          wallet.toLowerCase(),
          mandate.agentId,
          granted.join(","),
          days,
          now,
          row.attempt_id,
          now
        )
        .run()
      if (approved.meta.changes !== 1)
        throw new Failure(
          409,
          "already_decided",
          "This pairing request was already decided"
        )
      return reply({
        attemptId: row.attempt_id,
        status: "approved",
        vault: state.vault,
        mandateId: mandate.agentId,
        scopes: granted,
        days,
      })
    }
  )
}

// ---- exchange --------------------------------------------------------------

function challengeMessage({ row, config, vault, signer, nonce, expiresAt }) {
  return [
    "Guardian MCP pairing",
    "Purpose: prove that this device holds the signer key for one Guardian MCP pairing. This signature is not a payment and grants no spending rights.",
    `Attempt: ${row.attempt_id}`,
    `Origin: ${config.origin}`,
    `Chain: ${config.chainId}`,
    `Vault: ${vault}`,
    `Mandate: ${row.agent_id}`,
    `Signer: ${signer}`,
    `Scopes: ${row.approved_scopes}`,
    `Expires: ${new Date(expiresAt).toISOString()}`,
    `Nonce: ${nonce}`,
  ].join("\n")
}

async function currentState(context, row) {
  const { env, config, chain, client } = context
  const state = await chain.vaultState({
    env,
    config,
    client,
    vault: getAddress(row.vault_address),
    owner: getAddress(row.owner_address),
  })
  return { state, mandate: requireMandate(state, row.signer_address) }
}

// POST /api/mcp/pair/exchange. Authenticated by the device code, the signer
// address and, for the final step, a signature by the signer key.
export function exchangePairing(context) {
  return guarded(context, async (ctx) => {
    const { db, config, request, now, random } = ctx
    await networkLimit(db, request, now, "mcp-exchange", LIMITS.exchange)
    const body = await readJson(request, 4096)
    const wrong = async () => {
      await networkLimit(db, request, now, "mcp-bad-code", LIMITS.badCode)
      return new Failure(400, "invalid_code", "This pairing code is not valid")
    }
    if (
      typeof body.deviceCode !== "string" ||
      !DEVICE_CODE.test(body.deviceCode) ||
      typeof body.signer !== "string" ||
      !isAddress(body.signer, { strict: false }) ||
      (body.signature !== undefined &&
        (typeof body.signature !== "string" || !SIGNATURE.test(body.signature)))
    )
      throw await wrong()
    const signer = getAddress(body.signer)
    let row = await db
      .prepare("SELECT * FROM mcp_pairing_attempts WHERE device_code_hash = ?")
      .bind(deviceDigest(body.deviceCode))
      .first()
    if (
      !row ||
      row.chain_id !== config.chainId ||
      getAddress(row.signer_address) !== signer
    )
      throw await wrong()

    if (row.status === "consumed") return reply({ status: "consumed" })
    if (row.status === "denied") return reply({ status: "denied" })
    if (row.status === "cancelled" || Number(row.expires_at) <= now)
      return reply({ status: "expired" })
    if (Number(row.poll_count) >= MAX_POLLS)
      throw new Failure(
        429,
        "rate_limited",
        "This pairing attempt has been polled too often",
        {
          retryAfter: 60,
        }
      )

    if (row.status === "pending") {
      // One guarded statement decides who may poll now, so parallel pollers
      // cannot all pass.
      const polled = await db
        .prepare(
          "UPDATE mcp_pairing_attempts SET last_polled_at = ?, poll_count = poll_count + 1 " +
            "WHERE attempt_id = ? AND status = 'pending' AND (last_polled_at IS NULL OR last_polled_at + interval_seconds * 1000 - 1000 <= ?)"
        )
        .bind(now, row.attempt_id, now)
        .run()
      if (polled.meta.changes === 1)
        return reply({
          status: "pending",
          intervalSeconds: Number(row.interval_seconds),
        })
      const slowed = await db
        .prepare(
          "UPDATE mcp_pairing_attempts SET interval_seconds = MIN(interval_seconds + 5, ?), last_polled_at = ?, poll_count = poll_count + 1 WHERE attempt_id = ? AND status = 'pending' RETURNING interval_seconds"
        )
        .bind(MAX_POLL_SECONDS, now, row.attempt_id)
        .first()
      if (slowed)
        return reply({
          status: "slow_down",
          intervalSeconds: Number(slowed.interval_seconds),
        })
      // The owner decided in between: look again.
      row = await db
        .prepare("SELECT * FROM mcp_pairing_attempts WHERE attempt_id = ?")
        .bind(row.attempt_id)
        .first()
      if (row.status !== "approved")
        return reply({
          status: "pending",
          intervalSeconds: Number(row.interval_seconds),
        })
    }

    // Approved. The mandate must still be what the owner approved.
    const { mandate } = await currentState(ctx, row)
    const vault = getAddress(row.vault_address)
    const live =
      row.challenge_hash &&
      row.challenge_used_at === null &&
      Number(row.challenge_expires_at) > now

    if (body.signature === undefined) {
      if (live)
        return reply({
          status: "challenge",
          challenge: { message: row.challenge_message },
        })
      const nonce = random(16).toString("hex")
      const expiresAt = Math.min(now + CHALLENGE_MS, Number(row.expires_at))
      const message = challengeMessage({
        row,
        config,
        vault,
        signer,
        nonce,
        expiresAt,
      })
      const stored = await db
        .prepare(
          "UPDATE mcp_pairing_attempts SET challenge_hash = ?, challenge_message = ?, challenge_expires_at = ?, challenge_used_at = NULL " +
            "WHERE attempt_id = ? AND status = 'approved' AND (challenge_hash IS NULL OR challenge_used_at IS NOT NULL OR challenge_expires_at <= ?)"
        )
        .bind(sha256(message), message, expiresAt, row.attempt_id, now)
        .run()
      // A parallel request may have stored its challenge first; answer with the stored one.
      const current =
        stored.meta.changes === 1
          ? message
          : (
              await db
                .prepare(
                  "SELECT challenge_message FROM mcp_pairing_attempts WHERE attempt_id = ? AND status = 'approved'"
                )
                .bind(row.attempt_id)
                .first()
            )?.challenge_message
      if (!current) return reply({ status: "consumed" })
      return reply({ status: "challenge", challenge: { message: current } })
    }

    if (!live)
      throw new Failure(
        400,
        "challenge_expired",
        "The pairing challenge expired. Ask for a new one."
      )
    let valid = false
    try {
      valid = await verifyMessage({
        address: signer,
        message: row.challenge_message,
        signature: body.signature,
      })
    } catch {
      valid = false
    }
    if (!valid) {
      // A wrong signature spends the challenge; the next poll issues a new one.
      await db
        .prepare(
          "UPDATE mcp_pairing_attempts SET challenge_used_at = ? WHERE attempt_id = ? AND status = 'approved' AND challenge_hash = ?"
        )
        .bind(now, row.attempt_id, row.challenge_hash)
        .run()
      throw await wrongSignature(db, request, now)
    }

    const expiresAt = Math.min(
      now + Number(row.approved_days) * DAY,
      Number(mandate.expiresAt) * 1000
    )
    if (!(expiresAt > now))
      throw new Failure(
        409,
        "mandate_inactive",
        "The agent's mandate has expired"
      )
    const token = `gak_${randomBytes(32).toString("base64url")}`
    const credentialId = randomUUID()
    const scopes = parseScopes(row.approved_scopes.split(","))
    const label =
      `MCP ${row.device_label}`
        .replace(/[^\p{L}\p{N} ._-]/gu, "")
        .trim()
        .slice(0, 40) || null
    // One batch, one transaction. The credential is inserted only while this
    // attempt is still approved with an unused challenge and the vault is
    // under its credential cap; the attempt is consumed only if that
    // credential exists. Parallel requests and retries therefore mint at most
    // one credential for one approval.
    const [inserted, consumed] = await db.batch([
      db
        .prepare(
          "INSERT INTO agent_credentials (credential_id, token_hash, chain_id, vault_address, owner_address, agent_id, signer_address, scopes, label, created_at, expires_at) " +
            "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? " +
            "WHERE (SELECT count(*) FROM mcp_pairing_attempts WHERE attempt_id = ? AND status = 'approved' AND expires_at > ? AND challenge_hash = ? AND challenge_used_at IS NULL AND challenge_expires_at > ?) = 1 " +
            "AND (SELECT count(*) FROM agent_credentials WHERE chain_id = ? AND vault_address = ? AND revoked_at IS NULL AND expires_at > ?) < ?"
        )
        .bind(
          credentialId,
          hashToken(token),
          config.chainId,
          vault.toLowerCase(),
          row.owner_address,
          mandate.agentId,
          signer.toLowerCase(),
          scopes.join(","),
          label,
          now,
          expiresAt,
          row.attempt_id,
          now,
          row.challenge_hash,
          now,
          config.chainId,
          vault.toLowerCase(),
          now,
          MAX_ACTIVE_PER_VAULT
        ),
      db
        .prepare(
          "UPDATE mcp_pairing_attempts SET status = 'consumed', consumed_at = ?, challenge_used_at = ?, credential_id = ? " +
            "WHERE attempt_id = ? AND status = 'approved' AND challenge_hash = ? AND challenge_used_at IS NULL " +
            "AND EXISTS (SELECT 1 FROM agent_credentials WHERE credential_id = ?)"
        )
        .bind(
          now,
          now,
          credentialId,
          row.attempt_id,
          row.challenge_hash,
          credentialId
        ),
      // The signer has now proved possession of its key, so it may supersede
      // its own earlier pairing credentials that were never used: their token
      // probably never reached the device.
      db
        .prepare(
          "UPDATE agent_credentials SET revoked_at = ? WHERE revoked_at IS NULL AND last_used_at IS NULL AND credential_id <> ? " +
            "AND EXISTS (SELECT 1 FROM mcp_pairing_attempts WHERE attempt_id = ? AND credential_id = ?) " +
            "AND credential_id IN (SELECT credential_id FROM mcp_pairing_attempts WHERE chain_id = ? AND signer_address = ? AND credential_id IS NOT NULL)"
        )
        .bind(
          now,
          credentialId,
          row.attempt_id,
          credentialId,
          config.chainId,
          signer.toLowerCase()
        ),
    ])
    if (inserted.meta.changes === 1 && consumed.meta.changes === 1)
      return reply({
        status: "approved",
        credential: token,
        vault,
        chainId: config.chainId,
        mandateId: mandate.agentId,
        scopes,
        credentialId,
        expiresAt: new Date(expiresAt).toISOString(),
      })
    // Not minted. Find out why from the stored state.
    if (inserted.meta.changes === 1)
      await db
        .prepare(
          "UPDATE agent_credentials SET revoked_at = ? WHERE credential_id = ?"
        )
        .bind(now, credentialId)
        .run()
    const after = await db
      .prepare("SELECT status FROM mcp_pairing_attempts WHERE attempt_id = ?")
      .bind(row.attempt_id)
      .first()
    if (after?.status === "consumed") return reply({ status: "consumed" })
    if (after?.status === "approved")
      throw new Failure(
        409,
        "too_many_credentials",
        `A vault can have at most ${MAX_ACTIVE_PER_VAULT} active agent credentials. Revoke one in the owner console, then try again.`
      )
    return reply({ status: after?.status === "denied" ? "denied" : "expired" })
  })
}

async function wrongSignature(db, request, now) {
  await networkLimit(db, request, now, "mcp-bad-code", LIMITS.badCode)
  return new Failure(
    400,
    "signature_invalid",
    "The signature does not match the signer for this pairing"
  )
}

// ---- connection and disconnect --------------------------------------------

async function knownCredential(db, request, config) {
  const header = request.headers.get("authorization") || ""
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
  const invalid = new Failure(
    401,
    "credential_invalid",
    "A valid agent credential is required (Authorization: Bearer gak_...)"
  )
  if (!TOKEN.test(token)) throw invalid
  const row = await db
    .prepare(
      "SELECT * FROM agent_credentials WHERE token_hash = ? AND chain_id = ?"
    )
    .bind(hashToken(token), config.chainId)
    .first()
  if (!row) throw invalid
  return row
}

// GET /api/v1/agent/connection. Any scope. A credential that exists but is
// revoked, expired or whose mandate is gone still gets 200 with a status, so
// the client can say what is wrong.
export function agentConnection(context) {
  return guarded(
    context,
    async ({ db, env, config, request, now, chain, client }) => {
      await networkLimit(db, request, now, "agent-ip", LIMITS.agentNetwork)
      const row = await knownCredential(db, request, config)
      const key = `agent-cred:${sha256(row.credential_id)}`
      if (!(await consumeBudget(db, key, now, 60)))
        throw new Failure(
          429,
          "rate_limited",
          "Too many requests for this credential. Try again in a minute.",
          {
            retryAfter: 60,
          }
        )
      let status = "active"
      if (row.revoked_at) status = "revoked"
      else if (Number(row.expires_at) <= now) status = "expired"
      else {
        if (!row.last_used_at || now - Number(row.last_used_at) > 60_000)
          await db
            .prepare(
              "UPDATE agent_credentials SET last_used_at = ? WHERE credential_id = ?"
            )
            .bind(now, row.credential_id)
            .run()
        const state = await chain.vaultState({
          env,
          config,
          client,
          vault: getAddress(row.vault_address),
          owner: getAddress(row.owner_address),
        })
        const active = state && !state.legacy ? activeOf(state.mandates) : []
        const mine = active.find((m) => m.agentId === row.agent_id)
        if (
          !mine ||
          active.length !== 1 ||
          getAddress(mine.signer) !== getAddress(row.signer_address) ||
          state.selected?.agentId !== row.agent_id
        )
          status = "mandate_inactive"
      }
      return reply({
        vault: getAddress(row.vault_address),
        chainId: Number(row.chain_id),
        mandateId: row.agent_id,
        signer: getAddress(row.signer_address),
        scopes: row.scopes.split(","),
        expiresAt: new Date(Number(row.expires_at)).toISOString(),
        status,
      })
    },
    { flag: false }
  )
}

// POST /api/v1/agent/disconnect. Revokes only the presented credential. It
// needs no scope and no live mandate, and repeating it changes nothing.
export function agentDisconnect(context) {
  return guarded(
    context,
    async ({ db, config, request, now }) => {
      await networkLimit(db, request, now, "agent-ip", LIMITS.agentNetwork)
      const row = await knownCredential(db, request, config)
      await db
        .prepare(
          "UPDATE agent_credentials SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL"
        )
        .bind(now, row.credential_id)
        .run()
      return reply({ revoked: true })
    },
    { flag: false }
  )
}
