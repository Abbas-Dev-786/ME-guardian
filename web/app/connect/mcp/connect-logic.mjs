// Pure rules for the /connect/mcp consent page. No React, no network.

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
export const SCOPE_LIST = Object.freeze(["status", "proposals", "payments"])
export const MAX_DAYS = 30
export const DEFAULT_DAYS = 7
const DAY_MS = 86_400_000
const CODE = new RegExp(`^[${CODE_ALPHABET}]{8}$`)
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

// Accepts "abcd efgh", "ABCD-EFGH" or "abcdefgh". Returns "XXXX-XXXX" or null.
export function normalizeHumanCode(input) {
  if (typeof input !== "string") return null
  const raw = input.replace(/[\s-]+/g, "").toUpperCase()
  if (!CODE.test(raw)) return null
  return `${raw.slice(0, 4)}-${raw.slice(4)}`
}

// Requested scopes from the server: only known scopes, in a stable order.
// Status is always part of a connection.
export function requestedScopeList(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : []
  const set = new Set(list.map((item) => String(item).trim()))
  set.add("status")
  return SCOPE_LIST.filter((scope) => set.has(scope))
}

// The scopes the owner grants: a subset of what was requested, never more, and
// status always included.
export function selectScopes(requested, wanted) {
  const allowed = requestedScopeList(requested)
  const picked = new Set(Array.isArray(wanted) ? wanted : [])
  return allowed.filter((scope) => scope === "status" || picked.has(scope))
}

// Toggle one scope in a selection. Status cannot be removed, and a scope that
// was not requested cannot be added.
export function toggleScope(requested, current, scope, on) {
  const next = new Set(current)
  if (on) next.add(scope)
  else next.delete(scope)
  return selectScopes(requested, [...next])
}

// Whole days the credential may last: 30 at most, and never beyond the
// mandate. `expiresAt` is the mandate expiry in epoch seconds (string or
// number). 0 means the mandate is too close to expiry to approve.
export function durationCap(mandateExpiresAt, now = Date.now()) {
  const seconds = Number(mandateExpiresAt)
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  const days = Math.floor((seconds * 1000 - now) / DAY_MS)
  return Math.max(0, Math.min(MAX_DAYS, days))
}

export function clampDays(value, cap) {
  const number = Math.trunc(Number(value))
  if (!Number.isFinite(number) || cap < 1) return 0
  return Math.min(Math.max(number, 1), cap)
}

const same = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  ADDRESS.test(a) &&
  ADDRESS.test(b) &&
  a.toLowerCase() === b.toLowerCase()

// Classifies where the owner is in the first-connection flow.
// vault: { vault, source } | null. agents: the /api/owner/agents body or null
// while loading. Returns { kind, mandate? } where kind is one of:
// no-vault, loading, legacy, blocked, no-agent, ready, different-signer,
// not-selected, mandate-expiring.
export function classifyConnectState({ vault, agents, signer, now }) {
  if (!vault || !vault.vault) return { kind: "no-vault" }
  if (vault.source === "legacy") return { kind: "legacy" }
  if (!agents) return { kind: "loading" }
  const mandates = Array.isArray(agents.mandates) ? agents.mandates : []
  const active = mandates.filter((m) => m.active && !m.revoked && !m.expired)
  if (
    agents.blocked ||
    agents.complete === false ||
    agents.truncated ||
    active.length > 1
  )
    return { kind: "blocked", reason: agents.blockedReason || null }
  if (active.length === 0) return { kind: "no-agent" }
  const mandate = active[0]
  if (!same(mandate.signer, signer))
    return { kind: "different-signer", mandate }
  if (!mandate.selected) return { kind: "not-selected", mandate }
  if (durationCap(mandate.expiresAt, now) < 1)
    return { kind: "mandate-expiring", mandate }
  return { kind: "ready", mandate }
}

// What a failed attempt lookup means for the page.
export function lookupOutcome(status) {
  if (status === 404) return "unavailable-or-unknown"
  if (status === 401 || status === 403) return "signed-out"
  if (status === 429) return "rate-limited"
  return "error"
}

export function attemptIsOpen(attempt, now = Date.now()) {
  if (!attempt || attempt.status !== "pending") return false
  const expires = Date.parse(attempt.expiresAt)
  return Number.isFinite(expires) && expires > now
}

export function decisionBody({ attemptId, decision, vault, scopes, days }) {
  if (decision === "deny") return { attemptId, decision: "deny" }
  return { attemptId, decision, vault, scopes, days }
}
