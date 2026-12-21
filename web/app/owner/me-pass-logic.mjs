// Pure logic for the optional ME Pass account check. No React, no network.
// The confirmed ME Pass account is only a HINT for choosing a wallet. It never
// proves ownership and never approves anything.
import { evmToMeAddress } from "../../shared/me-address.mjs"

export const RESUME_PATHS = ["/owner", "/connect/mcp"]
export const TERMINAL = ["authorized", "cancelled", "expired", "failed"]
const SERVER_STATES = ["pending", ...TERMINAL]
const EVM = /^0x[0-9a-fA-F]{40}$/
const ME1 = /^me1[023456789acdefghjklmnpqrstuvwxyz]{38}$/
const MIN_INTERVAL_MS = 1000
const MAX_INTERVAL_MS = 30000
const DEFAULT_INTERVAL_MS = 3000

// Only the two known pages may be a resume target.
export function resumePath(pathname) {
  if (typeof pathname !== "string") return null
  const clean = pathname.split(/[?#]/)[0].replace(/(.)\/+$/, "$1")
  return RESUME_PATHS.includes(clean) ? clean : null
}

export function intervalMs(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_INTERVAL_MS
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, value * 1000))
}

function validDate(value) {
  if (typeof value !== "string") return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : null
}

// kind link: https URL only. kind code: show the text. kind fixture: text only.
// Anything else is rejected. No deep link or QR is ever built here.
export function parseLaunch(launch) {
  if (!launch || typeof launch !== "object") return null
  const instructions =
    typeof launch.instructions === "string" ? launch.instructions.trim() : ""
  if (!instructions || instructions.length > 1000) return null
  const value = typeof launch.value === "string" ? launch.value : null
  if (launch.kind === "link") {
    if (!value) return null
    try {
      const url = new URL(value)
      if (url.protocol !== "https:" || url.username || url.password) return null
      return { kind: "link", value: url.href, instructions }
    } catch {
      return null
    }
  }
  if (launch.kind === "code") {
    if (!value || value.length > 512) return null
    return { kind: "code", value, instructions }
  }
  if (launch.kind === "fixture") {
    return { kind: "fixture", value: null, instructions }
  }
  return null
}

export function parseStartResponse(status, body) {
  if (status === 404 && body?.code === "me_pass_unavailable")
    return { ok: false, reason: "unavailable" }
  if (status !== 200 || !body || typeof body !== "object")
    return { ok: false, reason: "failed" }
  const launch = parseLaunch(body.launch)
  const expiresAt = validDate(body.expiresAt)
  if (body.state !== "pending" || !launch || expiresAt === null)
    return { ok: false, reason: "failed" }
  return {
    ok: true,
    launch,
    expiresAt: body.expiresAt,
    intervalMs: intervalMs(body.intervalSeconds),
  }
}

// A confirmed account needs a valid 0x address, a valid me1 address, or both
// describing the same account.
export function parseHint(body) {
  const address =
    typeof body?.address === "string" && EVM.test(body.address)
      ? body.address.toLowerCase()
      : null
  const me =
    typeof body?.meAddress === "string" &&
    ME1.test(body.meAddress.toLowerCase())
      ? body.meAddress.toLowerCase()
      : null
  if (typeof body?.address === "string" && !address) return null
  if (typeof body?.meAddress === "string" && !me) return null
  if (!address && !me) return null
  if (address && me && evmToMeAddress(address) !== me) return null
  return { address, meAddress: me ?? evmToMeAddress(address) }
}

export function parseStatusResponse(status, body) {
  if (status !== 200 || !body || typeof body !== "object") return { ok: false }
  if (!SERVER_STATES.includes(body.state)) return { ok: false }
  const expiresAt = validDate(body.expiresAt)
  if (body.state === "authorized") {
    const hint = parseHint(body)
    if (!hint || expiresAt === null) return { ok: false }
    return { ok: true, state: "authorized", hint, expiresAt: body.expiresAt }
  }
  return { ok: true, state: body.state, expiresAt: body.expiresAt ?? null }
}

export const initialState = {
  phase: "idle", // idle | starting | waiting | authorized | cancelled | expired | failed | unavailable | skipped
  launch: null,
  intervalMs: DEFAULT_INTERVAL_MS,
  expiresAt: null,
  hint: null,
  failures: 0,
}

export const MAX_POLL_FAILURES = 5

export function canStart(state) {
  return ["idle", "cancelled", "expired", "failed", "skipped"].includes(
    state.phase
  )
}

export function shouldPoll(state) {
  return state.phase === "waiting"
}

export function isActive(state) {
  return state.phase === "starting" || state.phase === "waiting"
}

// Events: start, started{response}, startFailed, polled{response}, pollError,
// cancel, skip, hintExpired, unmount. Unknown events and events that do not
// fit the phase leave the state unchanged (so a late response is ignored).
export function reduce(state, event) {
  switch (event.type) {
    case "start":
      return canStart(state) ? { ...initialState, phase: "starting" } : state
    case "started": {
      if (state.phase !== "starting") return state
      const parsed = parseStartResponse(event.status, event.body)
      if (!parsed.ok)
        return {
          ...initialState,
          phase: parsed.reason === "unavailable" ? "unavailable" : "failed",
        }
      return {
        ...initialState,
        phase: "waiting",
        launch: parsed.launch,
        expiresAt: parsed.expiresAt,
        intervalMs: parsed.intervalMs,
      }
    }
    case "startFailed":
      return state.phase === "starting"
        ? { ...initialState, phase: "failed" }
        : state
    case "polled": {
      if (state.phase !== "waiting") return state
      const parsed = parseStatusResponse(event.status, event.body)
      if (!parsed.ok) return pollFailure(state)
      if (parsed.state === "pending") {
        if (
          state.expiresAt &&
          event.now !== undefined &&
          event.now > Date.parse(state.expiresAt)
        )
          return { ...initialState, phase: "expired" }
        return { ...state, failures: 0 }
      }
      if (parsed.state === "authorized")
        return {
          ...initialState,
          phase: "authorized",
          hint: parsed.hint,
          expiresAt: parsed.expiresAt,
        }
      return { ...initialState, phase: parsed.state }
    }
    case "pollError":
      return state.phase === "waiting" ? pollFailure(state) : state
    case "cancel":
      return isActive(state) || state.phase === "authorized"
        ? { ...initialState, phase: "cancelled" }
        : state
    case "skip":
      return isActive(state) ? state : { ...initialState, phase: "skipped" }
    case "hintExpired":
      return state.phase === "authorized"
        ? { ...initialState, phase: "expired" }
        : state
    case "unmount":
      return initialState
    default:
      return state
  }
}

function pollFailure(state) {
  const failures = state.failures + 1
  return failures >= MAX_POLL_FAILURES
    ? { ...initialState, phase: "failed" }
    : { ...state, failures }
}

export function hintExpired(state, now) {
  if (state.phase !== "authorized" || !state.expiresAt) return false
  return now >= Date.parse(state.expiresAt)
}

// Compare the hint with the wallet account the owner connected. Case
// insensitive; both 0x and me1 forms. Never a proof of ownership.
export function compareHint(hint, walletAddress) {
  if (!hint) return "no-hint"
  if (!walletAddress) return "no-wallet"
  if (typeof walletAddress !== "string" || !EVM.test(walletAddress))
    return "invalid"
  const wallet = walletAddress.toLowerCase()
  if (hint.address && hint.address !== wallet) return "mismatch"
  return evmToMeAddress(wallet) === hint.meAddress ? "match" : "mismatch"
}

// The three separate statuses. Only the wallet signature verifies ownership.
export function statuses({ state, walletAddress, association, now }) {
  const hint =
    state.phase === "authorized" && !hintExpired(state, now ?? Date.now())
      ? state.hint
      : null
  const comparison = compareHint(hint, walletAddress)
  return {
    comparison,
    account: hint
      ? comparison === "mismatch"
        ? "ME Pass account differs from the connected wallet"
        : comparison === "match"
          ? "ME Pass account matches the connected wallet (hint only)"
          : "ME Pass account found (hint only)"
      : "Not checked",
    wallet: walletAddress ? "Verified by your signed message" : "Not connected",
    association:
      association?.status === "associated"
        ? "Checked by Guardian"
        : association?.status
          ? "Not confirmed"
          : "Not checked",
  }
}

// Text for the aria-live region.
export function liveMessage(state, comparison) {
  switch (state.phase) {
    case "starting":
      return "Starting the ME Pass check."
    case "waiting":
      return "Waiting for you to confirm in ME Pass. You can continue with your wallet instead."
    case "cancelled":
      return "ME Pass check cancelled. Continue with your wallet."
    case "expired":
      return "The ME Pass check timed out or expired. Continue with your wallet or try again."
    case "failed":
      return "The ME Pass check did not complete. Continue with your wallet."
    case "unavailable":
      return "ME Pass is not available right now. Continue with your wallet."
    case "authorized":
      if (comparison === "mismatch")
        return "The ME Pass account does not match the connected wallet. Choose the right wallet or continue without ME Pass."
      if (comparison === "match")
        return "ME Pass account found and it matches the connected wallet. Ownership still needs your wallet signature."
      return "ME Pass account found. Connect your wallet and sign to prove ownership."
    default:
      return ""
  }
}

// Shown once an account was found and the wallet has not signed yet.
export function signatureRequiredMessage(state, walletVerified) {
  return state.phase === "authorized" && !walletVerified
    ? "Signature required: connect your wallet and sign the message to prove ownership."
    : ""
}
