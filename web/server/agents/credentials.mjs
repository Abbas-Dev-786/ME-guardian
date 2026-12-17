import { createHash, randomBytes, randomUUID } from "node:crypto"
import { getAddress, isAddress } from "viem"
import { consumeBudget } from "../identity/lookup-budget.mjs"
import { isAgentId } from "../vaults/agents.mjs"

// Scoped credentials for external agents (Phase 5). The owner issues one for an
// enrolled agent of one vault. A credential identifies the owner, vault and
// agent, carries scopes, expires no later than the mandate, and can be revoked
// or rotated. It never replaces the agent key: every payment still needs the
// agent's own signature. Only the SHA-256 of the token is stored.

export const SCOPES = Object.freeze(["proposals", "payments", "status"])
export const MAX_ACTIVE_PER_VAULT = 5
export const REQUESTS_PER_MINUTE = 60
const TOKEN = /^gak_[A-Za-z0-9_-]{43}$/
const DAY = 86_400_000

export class CredentialError extends Error {
  constructor(message, status, code) {
    super(message)
    this.name = "CredentialError"
    this.status = status
    this.code = code
  }
}

export const hashToken = (token) =>
  createHash("sha256").update(token).digest("hex")

export function parseScopes(value) {
  const list = Array.isArray(value) ? value : []
  const scopes = [...new Set(list)]
  if (scopes.length === 0 || scopes.some((scope) => !SCOPES.includes(scope)))
    throw new CredentialError(
      `Scopes must be a non-empty list of: ${SCOPES.join(", ")}`,
      400,
      "invalid_request"
    )
  return SCOPES.filter((scope) => scopes.includes(scope))
}

const cleanLabel = (label) =>
  typeof label === "string"
    ? label
        .replace(/[^\p{L}\p{N} ._-]/gu, "")
        .trim()
        .slice(0, 40) || null
    : null

export function credentialView(row, now = Date.now()) {
  return {
    credentialId: row.credential_id,
    vault: getAddress(row.vault_address),
    agentId: row.agent_id,
    signer: getAddress(row.signer_address),
    scopes: row.scopes.split(","),
    label: row.label,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    expiresAt: new Date(Number(row.expires_at)).toISOString(),
    revokedAt: row.revoked_at
      ? new Date(Number(row.revoked_at)).toISOString()
      : null,
    replacedBy: row.replaced_by,
    lastUsedAt: row.last_used_at
      ? new Date(Number(row.last_used_at)).toISOString()
      : null,
    state: row.revoked_at
      ? "revoked"
      : Number(row.expires_at) <= now
        ? "expired"
        : "active",
  }
}

// Issues a credential and returns its token once. `mandateExpiresAt` is the
// on-chain mandate expiry in milliseconds; the credential never outlives it.
export async function issueCredential(
  db,
  {
    chainId,
    vault,
    owner,
    agentId,
    signer,
    scopes,
    label = null,
    days,
    mandateExpiresAt,
    now = Date.now(),
  }
) {
  if (!isAgentId(agentId)) throw new Error("Invalid agent ID")
  if (!isAddress(vault) || !isAddress(owner) || !isAddress(signer))
    throw new Error("Invalid address")
  if (!Number.isInteger(days) || days < 1 || days > 30)
    throw new CredentialError(
      "A credential lasts 1 to 30 days",
      400,
      "invalid_request"
    )
  const granted = parseScopes(scopes)
  const expiresAt = Math.min(now + days * DAY, Number(mandateExpiresAt))
  if (!(expiresAt > now))
    throw new CredentialError(
      "The agent's mandate has expired",
      409,
      "mandate_inactive"
    )
  const token = `gak_${randomBytes(32).toString("base64url")}`
  const credentialId = randomUUID()
  // One guarded insert: it only runs while the vault has fewer active
  // credentials than the cap, so parallel requests cannot pass it.
  const inserted = await db
    .prepare(
      "INSERT INTO agent_credentials (credential_id, token_hash, chain_id, vault_address, owner_address, agent_id, signer_address, scopes, label, created_at, expires_at) " +
        "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM agent_credentials WHERE chain_id = ? AND vault_address = ? AND revoked_at IS NULL AND expires_at > ?) < ?"
    )
    .bind(
      credentialId,
      hashToken(token),
      chainId,
      vault.toLowerCase(),
      owner.toLowerCase(),
      agentId,
      signer.toLowerCase(),
      granted.join(","),
      cleanLabel(label),
      now,
      expiresAt,
      chainId,
      vault.toLowerCase(),
      now,
      MAX_ACTIVE_PER_VAULT
    )
    .run()
  if (inserted.meta.changes !== 1)
    throw new CredentialError(
      `A vault can have at most ${MAX_ACTIVE_PER_VAULT} active agent credentials. Revoke one first.`,
      409,
      "too_many_credentials"
    )
  const row = await db
    .prepare("SELECT * FROM agent_credentials WHERE credential_id = ?")
    .bind(credentialId)
    .first()
  return { token, credential: credentialView(row, now) }
}

export async function listCredentials(db, chainId, vault, now = Date.now()) {
  const { results } = await db
    .prepare(
      "SELECT * FROM agent_credentials WHERE chain_id = ? AND vault_address = ? ORDER BY created_at DESC LIMIT 50"
    )
    .bind(chainId, vault.toLowerCase())
    .all()
  return results.map((row) => credentialView(row, now))
}

async function credentialOfVault(db, chainId, vault, credentialId) {
  if (typeof credentialId !== "string" || !/^[0-9a-f-]{36}$/.test(credentialId))
    return null
  return db
    .prepare(
      "SELECT * FROM agent_credentials WHERE credential_id = ? AND chain_id = ? AND vault_address = ?"
    )
    .bind(credentialId, chainId, vault.toLowerCase())
    .first()
}

export async function revokeCredential(
  db,
  { chainId, vault, credentialId, now = Date.now() }
) {
  const row = await credentialOfVault(db, chainId, vault, credentialId)
  if (!row) throw new CredentialError("Credential not found", 404, "not_found")
  await db
    .prepare(
      "UPDATE agent_credentials SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL"
    )
    .bind(now, credentialId)
    .run()
  return credentialView(
    await credentialOfVault(db, chainId, vault, credentialId),
    now
  )
}

// Replaces an active credential with a new token for the same agent, scopes
// and expiry, and revokes the old one. If the old one was revoked in the
// meantime, the new one is revoked too and the rotation fails.
export async function rotateCredential(
  db,
  { chainId, vault, credentialId, now = Date.now() }
) {
  const old = await credentialOfVault(db, chainId, vault, credentialId)
  if (!old) throw new CredentialError("Credential not found", 404, "not_found")
  if (old.revoked_at || Number(old.expires_at) <= now)
    throw new CredentialError(
      "Only an active credential can be rotated",
      409,
      "credential_inactive"
    )
  const token = `gak_${randomBytes(32).toString("base64url")}`
  const id = randomUUID()
  await db
    .prepare(
      "INSERT INTO agent_credentials (credential_id, token_hash, chain_id, vault_address, owner_address, agent_id, signer_address, scopes, label, created_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(
      id,
      hashToken(token),
      old.chain_id,
      old.vault_address,
      old.owner_address,
      old.agent_id,
      old.signer_address,
      old.scopes,
      old.label,
      now,
      old.expires_at
    )
    .run()
  const revoked = await db
    .prepare(
      "UPDATE agent_credentials SET revoked_at = ?, replaced_by = ? WHERE credential_id = ? AND revoked_at IS NULL"
    )
    .bind(now, id, credentialId)
    .run()
  if (revoked.meta.changes !== 1) {
    await db
      .prepare(
        "UPDATE agent_credentials SET revoked_at = ? WHERE credential_id = ?"
      )
      .bind(now, id)
      .run()
    throw new CredentialError(
      "Only an active credential can be rotated",
      409,
      "credential_inactive"
    )
  }
  const row = await db
    .prepare("SELECT * FROM agent_credentials WHERE credential_id = ?")
    .bind(id)
    .first()
  return { token, credential: credentialView(row, now) }
}

// Checks the bearer credential on an agent request: present, known, not
// revoked, not expired, carrying `scope`, and within its own rate limit.
// Every failure to identify the credential gives the same answer.
export async function authenticateAgent({
  request,
  db,
  chainId,
  scope,
  now = Date.now(),
}) {
  const header = request.headers.get("authorization") || ""
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
  const invalid = new CredentialError(
    "A valid agent credential is required (Authorization: Bearer gak_...)",
    401,
    "credential_invalid"
  )
  if (!TOKEN.test(token)) throw invalid
  const row = await db
    .prepare(
      "SELECT * FROM agent_credentials WHERE token_hash = ? AND chain_id = ?"
    )
    .bind(hashToken(token), chainId)
    .first()
  if (!row || row.revoked_at || Number(row.expires_at) <= now) throw invalid
  if (!row.scopes.split(",").includes(scope))
    throw new CredentialError(
      `This credential does not have the "${scope}" scope`,
      403,
      "scope_missing"
    )
  const key = `agent-cred:${createHash("sha256").update(row.credential_id).digest("hex")}`
  if (!(await consumeBudget(db, key, now, REQUESTS_PER_MINUTE)))
    throw new CredentialError(
      "Too many requests for this credential. Try again in a minute.",
      429,
      "rate_limited"
    )
  if (!row.last_used_at || now - Number(row.last_used_at) > 60_000)
    await db
      .prepare(
        "UPDATE agent_credentials SET last_used_at = ? WHERE credential_id = ?"
      )
      .bind(now, row.credential_id)
      .run()
  return {
    credentialId: row.credential_id,
    vault: getAddress(row.vault_address),
    owner: getAddress(row.owner_address),
    agentId: row.agent_id,
    signer: getAddress(row.signer_address),
    scopes: row.scopes.split(","),
  }
}
