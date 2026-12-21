import { createHash, randomBytes, randomUUID } from "node:crypto"
import { getAddress } from "viem"
import { evmToMeAddress } from "../../shared/me-address.mjs"
import { clientBudgetKey } from "../client-key.mjs"
import { consumeBudget } from "../identity/lookup-budget.mjs"
import { AccessError, requireOrigin } from "../vaults/access.mjs"
import {
  ProviderError,
  createProvider,
  launchReady,
  mePassCallbackUrl,
  mePassSettings,
} from "./provider.mjs"

// Browser-bound ME Pass account check (plan/ME-pass.md phase B;
// plan/ME-PASS-CONTRACT.md). The result is an account hint only.
//
//   start       creates an attempt, asks the provider for an auth code
//   callback    the provider's server call; records the outcome once
//   status      the owning browser polls for the outcome
//   disconnect  the owning browser ends its attempt
//
// Three codes stay apart: the provider's auth code (digest in this table), the
// MCP human code and the MCP device code (never seen here). A callback creates
// no owner session, pairing decision, credential or transaction: this module
// touches only me_pass_attempts and the rate-limit table.
//
// Stored: SHA-256 digests of the browser token and the auth code, the state and
// one validated lowercase address. Never stored or logged: the access token,
// the secret, query strings, names, phone, email or ME ID.

export const ATTEMPT_MS = 10 * 60_000
export const POLL_SECONDS = 3
export const COOKIE = "guardian_me_pass"
export const RESUME_PATHS = ["/owner", "/connect/mcp"]
const CLAIM_MS = 30_000
const MAX_LIVE_ATTEMPTS = 1000
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const COOKIE_PATTERN = new RegExp(
  `(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`
)
const CODE_PARAM = /^[\x21-\x7e]{8,512}$/
const TOKEN_PARAM = /^[\x21-\x7e]{1,2048}$/

const LIMITS = {
  start: 10,
  startGlobal: 120,
  status: 120,
  disconnect: 30,
  callback: 300,
  badCallback: 30,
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
const tokenDigest = (token) => sha256(`guardian-me-pass-browser:${token}`)
const codeDigest = (code) => sha256(`guardian-me-pass-auth-code:${code}`)

const PRIVATE = { "Cache-Control": "no-store, private" }

function reply(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { ...PRIVATE, ...headers } })
}

const plain = (text, status = 200) =>
  new Response(text, {
    status,
    headers: { ...PRIVATE, "Content-Type": "text/plain; charset=utf-8" },
  })

function cookieHeader(token, maxAgeSeconds) {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/api/me-pass; Max-Age=${maxAgeSeconds}`
}

function browserToken(request) {
  return request.headers.get("cookie")?.match(COOKIE_PATTERN)?.[1] ?? null
}

async function limit(db, key, now, max) {
  if (await consumeBudget(db, key, now, max)) return
  const retryAfter = Math.max(1, Math.ceil((60_000 - (now % 60_000)) / 1000))
  throw new Failure(429, "rate_limited", "Too many requests", { retryAfter })
}

// A fresh clock read for steps that follow an awaited provider call. Tests may
// inject context.clock; otherwise it matches the request's now.
const freshNow = (context) =>
  typeof context.clock === "function"
    ? context.clock()
    : (context.now ?? Date.now())

const globalKey = (name) => `${name}:${"0".repeat(63)}1`

function unavailable() {
  return new Failure(404, "me_pass_unavailable", "Not available")
}

// Fixture launch data exists only in the test environment. Real mode has no
// launch source until the provider documents the method.
function launchFor(context, settings, authCode) {
  if (typeof context.launch === "function") return context.launch(authCode)
  if (launchReady(settings))
    return {
      kind: "fixture",
      value: null,
      instructions: "Test fixture. Complete the check in the simulated app.",
    }
  return null
}

function validLaunch(launch) {
  return (
    launch &&
    ["link", "code", "fixture"].includes(launch.kind) &&
    (launch.value === null ||
      (typeof launch.value === "string" && launch.value.length <= 2048)) &&
    typeof launch.instructions === "string" &&
    (launch.kind !== "link" ||
      (typeof launch.value === "string" && launch.value.startsWith("https://")))
  )
}

async function guarded(context, work, { feature = true } = {}) {
  try {
    const env = context.env ?? {}
    const settings = mePassSettings(env, {
      allowFixture: context.allowFixture === true,
      ...(context.environments ? { environments: context.environments } : {}),
    })
    const available = settings !== null && mePassCallbackUrl(context.config)
    if (feature && !available) throw unavailable()
    return await work({
      db: env.GUARDIAN_IDENTITY_DB,
      env,
      settings,
      config: context.config,
      request: context.request,
      now: context.now ?? Date.now(),
      random: context.randomBytes ?? randomBytes,
    })
  } catch (error) {
    if (error instanceof Failure)
      return reply(
        { error: error.message, code: error.code },
        error.status,
        error.extra.retryAfter !== undefined
          ? { "Retry-After": String(error.extra.retryAfter) }
          : {}
      )
    if (error instanceof AccessError)
      return reply({ error: error.message, code: "forbidden" }, error.status)
    // Only the error class is logged: never a message, URL or query string.
    console.error("ME Pass failed:", error?.name || "unknown")
    return reply(
      { error: "Guardian is unavailable. Retry later.", code: "unavailable" },
      503
    )
  }
}

const providerFor = (context, settings) =>
  createProvider(settings, {
    fetch: context.fetch,
    timeoutMs: context.timeoutMs,
    now: context.providerNow,
    nonce: context.nonce,
  })

// ---- start -----------------------------------------------------------------

// POST /api/me-pass/start
export function startMePass(context) {
  return guarded(
    context,
    async ({ db, settings, config, request, now, random }) => {
      requireOrigin(request, config, { write: true })
      await limit(
        db,
        clientBudgetKey(request, "me-pass-start"),
        now,
        LIMITS.start
      )
      await limit(db, globalKey("me-pass-start-all"), now, LIMITS.startGlobal)
      let body
      try {
        const text = await request.text()
        if (text.length > 512) throw new Error("large")
        body = JSON.parse(text)
      } catch {
        throw new Failure(400, "invalid_request", "Invalid request")
      }
      if (
        !body ||
        typeof body !== "object" ||
        !RESUME_PATHS.includes(body.resume)
      )
        throw new Failure(400, "invalid_request", "Invalid resume path")
      if (!launchFor(context, settings, "x")) throw unavailable()
      const live = await db
        .prepare(
          "SELECT count(*) AS n FROM me_pass_attempts WHERE state IN ('pending', 'processing') AND expires_at > ?"
        )
        .bind(now)
        .first()
      if (Number(live?.n) >= MAX_LIVE_ATTEMPTS)
        throw new Failure(503, "busy", "Too many open requests")

      let issued
      try {
        issued = await providerFor(context, settings).createAuthCode()
      } catch (error) {
        if (error instanceof ProviderError) {
          console.error("ME Pass provider:", error.code)
          throw new Failure(
            503,
            "unavailable",
            "Guardian is unavailable. Retry later."
          )
        }
        throw error
      }
      const launch = launchFor(context, settings, issued.authCode)
      if (!validLaunch(launch)) throw unavailable()

      const token = random(32).toString("base64url")
      const expiresAt = now + Math.min(ATTEMPT_MS, issued.expiresInMs)
      const previous = browserToken(request)
      const statements = []
      if (previous)
        // Supersede this browser's earlier attempt, whatever its state.
        statements.push(
          db
            .prepare(
              "UPDATE me_pass_attempts SET state = 'closed', address = NULL, updated_at = ? WHERE browser_token_hash = ? AND state <> 'closed'"
            )
            .bind(now, tokenDigest(previous))
        )
      statements.push(
        db
          .prepare(
            "INSERT INTO me_pass_attempts (attempt_id, browser_token_hash, auth_code_hash, state, resume_path, created_at, expires_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)"
          )
          .bind(
            randomUUID(),
            tokenDigest(token),
            codeDigest(issued.authCode),
            body.resume,
            now,
            expiresAt,
            now
          )
      )
      try {
        await db.batch(statements)
      } catch (error) {
        if (/UNIQUE|constraint/i.test(String(error?.message)))
          throw new Failure(503, "busy", "Try again")
        throw error
      }
      return reply(
        {
          state: "pending",
          launch: {
            kind: launch.kind,
            value: launch.value,
            instructions: launch.instructions,
          },
          expiresAt: new Date(expiresAt).toISOString(),
          intervalSeconds: POLL_SECONDS,
        },
        200,
        {
          "Set-Cookie": cookieHeader(
            token,
            Math.min(600, Math.max(1, Math.ceil((expiresAt - now) / 1000)))
          ),
        }
      )
    }
  )
}

// ---- callback --------------------------------------------------------------

// The provider documents string outcomes: result is success or fail and
// cancelResult is manualCancel or timeOutCancel. The Boolean forms below are
// the explicit fixture spellings and nothing else is accepted. `used` only says
// whether the QR code was used; it never decides the outcome by itself.
const RESULT = {
  success: "success",
  true: "success",
  fail: "fail",
  false: "fail",
}
const CANCEL = {
  manualCancel: "manual",
  true: "manual",
  timeOutCancel: "timeout",
  false: null,
}
const USED = { true: true, false: false }

// Maps a documented value, or undefined for an absent or empty field. An
// unknown value returns INVALID.
const INVALID = Symbol("invalid")
function field(values, name, table) {
  const value = values.get(name)
  if (value === undefined || value === "") return undefined
  return Object.hasOwn(table, value) ? table[value] : INVALID
}

// Tolerant parsing ("&&code=" and empty pairs are fine), strict meaning:
// repeated names, unknown values and contradictory fields are all rejected.
//
//   result=success, used=true, token, no cancellation -> { outcome: "success" }
//   result=fail, no cancellation                       -> { outcome: "failed" }
//   cancelResult=manualCancel, no or failed result     -> { outcome: "cancelled" }
//   cancelResult=timeOutCancel, no or failed result    -> { outcome: "expired" }
export function parseCallback(url) {
  const raw = url.search
  if (raw.length > 4096) return null
  const values = new Map()
  for (const [name, value] of new URLSearchParams(raw)) {
    if (
      !["accessToken", "code", "used", "result", "cancelResult"].includes(name)
    )
      continue
    if (values.has(name)) return null
    values.set(name, value)
  }
  const code = values.get("code")
  if (!code || !CODE_PARAM.test(code)) return null
  const result = field(values, "result", RESULT)
  const cancel = field(values, "cancelResult", CANCEL)
  const used = field(values, "used", USED)
  if (result === INVALID || cancel === INVALID || used === INVALID) return null
  if (cancel) {
    if (result === "success") return null
    return { code, outcome: cancel === "manual" ? "cancelled" : "expired" }
  }
  if (result === "fail") return { code, outcome: "failed" }
  if (result !== "success" || used !== true) return null
  const accessToken = values.get("accessToken")
  if (!accessToken || !TOKEN_PARAM.test(accessToken)) return null
  return { code, outcome: "success", accessToken }
}

// GET /api/me-pass/callback (the provider; no cookie)
export function mePassCallback(context) {
  return guarded(context, async ({ db, settings, request, now, random }) => {
    await limit(
      db,
      clientBudgetKey(request, "me-pass-callback"),
      now,
      LIMITS.callback
    )
    const parsed = parseCallback(new URL(request.url))
    if (!parsed) {
      await limit(
        db,
        clientBudgetKey(request, "me-pass-bad-callback"),
        now,
        LIMITS.badCallback
      )
      return plain("invalid", 400)
    }
    const row = await db
      .prepare(
        "SELECT attempt_id, state, expires_at, claimed_at FROM me_pass_attempts WHERE auth_code_hash = ?"
      )
      .bind(codeDigest(parsed.code))
      .first()
    if (!row) {
      await limit(
        db,
        clientBudgetKey(request, "me-pass-bad-callback"),
        now,
        LIMITS.badCallback
      )
      return plain("unknown", 404)
    }
    // Late, closed, finished and duplicate deliveries change nothing. Every
    // update below also re-checks the state, so a competing delivery that
    // lands in between cannot be overwritten.
    if (Number(row.expires_at) <= now) return plain("ok")

    const closePending = (sql, ...args) =>
      db
        .prepare(
          sql + " WHERE attempt_id = ? AND state = 'pending' AND expires_at > ?"
        )
        .bind(...args, row.attempt_id, now)
        .run()

    if (parsed.outcome === "cancelled") {
      await closePending(
        "UPDATE me_pass_attempts SET state = 'cancelled', updated_at = ?, completed_at = ?",
        now,
        now
      )
      return plain("ok")
    }
    if (parsed.outcome === "failed") {
      await closePending(
        "UPDATE me_pass_attempts SET state = 'failed', updated_at = ?, completed_at = ?",
        now,
        now
      )
      return plain("ok")
    }
    if (parsed.outcome === "expired") {
      // The provider says the attempt timed out. There is no expired state:
      // moving the expiry to now lets the status route derive it.
      await closePending(
        "UPDATE me_pass_attempts SET expires_at = ?, updated_at = ?",
        now,
        now
      )
      return plain("ok")
    }

    // A claim older than CLAIM_MS belongs to a delivery that may have sent the
    // token and then died. Whether the provider accepts a token twice is
    // unconfirmed, so the attempt ends instead of exchanging again.
    if (row.state === "processing" && Number(row.claimed_at) < now - CLAIM_MS) {
      await db
        .prepare(
          "UPDATE me_pass_attempts SET state = 'failed', claim_id = NULL, completed_at = ?, updated_at = ? " +
            "WHERE attempt_id = ? AND state = 'processing' AND claimed_at < ? AND expires_at > ?"
        )
        .bind(now, now, row.attempt_id, now - CLAIM_MS, now)
        .run()
      return plain("ok")
    }

    // Exactly one delivery wins the claim and calls the provider, once.
    const claimId = random(16).toString("hex")
    const claim = await db
      .prepare(
        "UPDATE me_pass_attempts SET state = 'processing', claim_id = ?, claimed_at = ?, updated_at = ? " +
          "WHERE attempt_id = ? AND expires_at > ? AND state = 'pending'"
      )
      .bind(claimId, now, now, row.attempt_id, now)
      .run()
    if (claim.meta.changes !== 1) return plain("ok")

    const finish = (sql, ...args) =>
      db
        .prepare(
          sql +
            " WHERE attempt_id = ? AND claim_id = ? AND state = 'processing'"
        )
        .bind(...args, row.attempt_id, claimId)
        .run()
    const fail = () =>
      finish(
        "UPDATE me_pass_attempts SET state = 'failed', claim_id = NULL, completed_at = ?, updated_at = ?",
        now,
        now
      )
    let address
    try {
      ;({ address } = await providerFor(context, settings).userAuthInfo(
        parsed.accessToken
      ))
    } catch (error) {
      // Any failure after the token was sent is indeterminate (the provider
      // may have consumed it), so the token is never sent again. The owner
      // starts a fresh attempt.
      if (error instanceof ProviderError)
        console.error("ME Pass provider:", error.code)
      await fail().catch(() => {})
      if (error instanceof ProviderError) return plain("ok")
      throw error
    }
    try {
      // The provider call took time. Read the clock again: a result that
      // arrives after the deadline must not persist an address.
      const done = freshNow(context)
      const saved = await db
        .prepare(
          "UPDATE me_pass_attempts SET state = 'authorized', address = ?, completed_at = ?, updated_at = ?, claim_id = NULL " +
            "WHERE attempt_id = ? AND claim_id = ? AND state = 'processing' AND expires_at > ?"
        )
        .bind(address, done, done, row.attempt_id, claimId, done)
        .run()
      if (saved.meta.changes !== 1)
        // Expired in flight: back to pending with no address; status then
        // reports expired and later deliveries are ignored.
        await db
          .prepare(
            "UPDATE me_pass_attempts SET state = 'pending', address = NULL, claim_id = NULL, updated_at = ? " +
              "WHERE attempt_id = ? AND claim_id = ? AND state = 'processing'"
          )
          .bind(done, row.attempt_id, claimId)
          .run()
    } catch (error) {
      await fail().catch(() => {})
      throw error
    }
    return plain("ok")
  })
}
// ---- status ----------------------------------------------------------------

async function ownAttempt(db, request) {
  const token = browserToken(request)
  if (!token || !TOKEN.test(token)) return null
  return db
    .prepare(
      "SELECT attempt_id, state, address, expires_at FROM me_pass_attempts WHERE browser_token_hash = ?"
    )
    .bind(tokenDigest(token))
    .first()
}

// POST /api/me-pass/status
export function mePassStatus(context) {
  return guarded(context, async ({ db, config, request, now }) => {
    requireOrigin(request, config, { write: true })
    await limit(
      db,
      clientBudgetKey(request, "me-pass-status"),
      now,
      LIMITS.status
    )
    const row = await ownAttempt(db, request)
    if (!row)
      throw new Failure(
        404,
        "me_pass_no_attempt",
        "No attempt for this browser"
      )
    const expiresAt = new Date(Number(row.expires_at)).toISOString()
    let state = row.state
    if (state === "processing") state = "pending"
    if (state === "closed") state = "cancelled"
    if (
      Number(row.expires_at) <= now &&
      state !== "cancelled" &&
      state !== "failed"
    )
      state = "expired"
    if (state === "authorized" && row.address) {
      const address = getAddress(row.address)
      return reply({
        state,
        address,
        meAddress: evmToMeAddress(address),
        expiresAt,
      })
    }
    return reply({ state, expiresAt })
  })
}

// ---- disconnect ------------------------------------------------------------

// POST /api/me-pass/disconnect. Touches nothing but this attempt: owner
// sessions, MCP credentials and mandates are independent.
export function mePassDisconnect(context) {
  return guarded(
    context,
    async ({ db, config, request, now }) => {
      requireOrigin(request, config, { write: true })
      await limit(
        db,
        clientBudgetKey(request, "me-pass-disconnect"),
        now,
        LIMITS.disconnect
      )
      const token = browserToken(request)
      if (token)
        await db
          .prepare(
            "UPDATE me_pass_attempts SET state = 'closed', address = NULL, updated_at = ? WHERE browser_token_hash = ? AND state <> 'closed'"
          )
          .bind(now, tokenDigest(token))
          .run()
      return reply({ ok: true }, 200, {
        "Set-Cookie": cookieHeader("", 0),
      })
    },
    { feature: false }
  )
}
