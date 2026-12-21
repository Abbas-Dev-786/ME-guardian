import { createDecipheriv, createHmac, randomBytes } from "node:crypto"

// Server-only adapter for the ME Pass Authorization API (plan/ME-pass.md,
// phase B; plan/ME-PASS-CONTRACT.md). Nothing here is imported by client code.
//
// Rules this module keeps:
//  - the provider base URL comes only from the allowlist below, never from
//    free text in the environment. The allowlist is EMPTY until the provider
//    confirms its hosts; the `fixture` environment exists only for tests and
//    only when the caller passes `allowFixture` (no route does).
//  - the secret key signs and decrypts; it is never returned, logged or stored.
//  - errors carry a short code only. They never contain a URL, a query string,
//    an access token, an auth code, a response body or the secret.
//  - decrypted personal fields are dropped: only a validated address leaves.

export const AUTH_PATH = "/customer/openWeb/app/auth"
export const FIXTURE_ENVIRONMENT = "fixture"
export const FIXTURE_BASE_URL = "https://me-pass.fixture.invalid"
// UNCONFIRMED: the web scope is empty while the CLI check requests "user_info".
// The minimum grant is pending provider confirmation; do not change it
// without that confirmation.
export const DEFAULT_SCOPE = ""
export const REQUEST_TIMEOUT_MS = 5000
const MAX_BODY = 16 * 1024

// Real provider hosts go here once confirmed, one per environment, https only.
// Staging and production stay separate entries.
export const PROVIDER_ENVIRONMENTS = Object.freeze({})

const APP_CODE = /^[A-Za-z0-9_.-]{1,128}$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const ZERO_ADDRESS = /^0x0{40}$/
const AUTH_CODE = /^[\x21-\x7e]{8,512}$/

// Provider business codes kept as a sanitized diagnostic on ProviderError.
// An explicit allowlist: the documented parameter and application codes plus
// the documented authorization codes (Authorization API, section 8). Bare
// numbers, undocumented codes (such as CUSTOMER20015) and any message text
// are not kept.
export const PROVIDER_CODES = Object.freeze(
  new Set([
    "CUSTOMER00001",
    "CUSTOMER30001",
    "CUSTOMER30002",
    "CUSTOMER30003",
    "CUSTOMER20010",
    "CUSTOMER20011",
    "CUSTOMER20012",
    "CUSTOMER20013",
    "CUSTOMER20014",
    "CUSTOMER20016",
    "CUSTOMER20020",
    "CUSTOMER20021",
  ])
)

export class ProviderError extends Error {
  // providerCode: an allowlisted provider business code, diagnostics only.
  constructor(code, { retryable = false, providerCode } = {}) {
    super(code)
    this.name = "ProviderError"
    this.code = code
    this.retryable = retryable
    if (providerCode !== undefined) this.providerCode = providerCode
  }
}

// The exact string the provider signs. Scope may be empty.
export const signingString = ({ appCode, nonce, scope, timestamp }) =>
  `appCode=${appCode}&nonce=${nonce}&scope=${scope}&timestamp=${timestamp}`

export const signRequest = (fields, secretKey) =>
  createHmac("sha256", secretKey)
    .update(signingString(fields), "utf8")
    .digest("hex")

// AES-256 key: the UTF-8 bytes of the secret, zero padded or truncated to 32.
export function aesKey(secretKey) {
  const key = Buffer.alloc(32)
  Buffer.from(String(secretKey), "utf8").copy(key, 0, 0, 32)
  return key
}

// AES-256-ECB with PKCS padding, hex input. Returns the parsed JSON object.
export function decryptUserInfo(hex, secretKey) {
  if (typeof hex !== "string" || !/^(?:[0-9a-fA-F]{2}){16,8192}$/.test(hex))
    throw new ProviderError("bad_payload")
  try {
    const decipher = createDecipheriv("aes-256-ecb", aesKey(secretKey), null)
    const text = Buffer.concat([
      decipher.update(Buffer.from(hex, "hex")),
      decipher.final(),
    ]).toString("utf8")
    const value = JSON.parse(text)
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("shape")
    return value
  } catch {
    throw new ProviderError("bad_payload")
  }
}

// Settings. Returns null unless the feature is on and complete. The result
// never goes to a browser.
export function mePassSettings(
  env,
  { allowFixture = false, environments = PROVIDER_ENVIRONMENTS } = {}
) {
  if (!env || env.GUARDIAN_ME_PASS_ENABLED !== "true") return null
  const environment = String(env.GUARDIAN_ME_PASS_ENVIRONMENT ?? "")
  const baseUrl =
    Object.hasOwn(environments, environment) &&
    typeof environments[environment] === "string"
      ? environments[environment]
      : allowFixture && environment === FIXTURE_ENVIRONMENT
        ? FIXTURE_BASE_URL
        : null
  if (!baseUrl) return null
  const url = new URL(baseUrl)
  if (url.protocol !== "https:" || url.username || url.search || url.hash)
    return null
  const appCode = String(env.GUARDIAN_ME_PASS_APP_CODE ?? "")
  const secretKey = String(env.GUARDIAN_ME_PASS_SECRET_KEY ?? "")
  if (!APP_CODE.test(appCode) || secretKey.length < 8) return null
  return {
    environment,
    baseUrl: url.origin + url.pathname.replace(/\/$/, ""),
    appCode,
    secretKey,
  }
}

// The fixed callback URL registered with the provider, derived from the
// configured origin. Null unless that origin is HTTPS.
export function mePassCallbackUrl(config) {
  try {
    const origin = new URL(config.origin)
    return origin.protocol === "https:"
      ? new URL("/api/me-pass/callback", origin).toString()
      : null
  } catch {
    return null
  }
}

// Only the test fixture can hand off today: the real launch format is unknown.
// Keep in step with launchFor in attempts.mjs.
export const launchReady = (settings) =>
  settings?.environment === FIXTURE_ENVIRONMENT

// True only when the feature is on, configured, has an HTTPS callback and a
// launch handoff exists. A configured gateway alone is not enough.
export const mePassAvailable = (env, config, options) => {
  const settings = mePassSettings(env, options)
  return (
    settings !== null &&
    launchReady(settings) &&
    mePassCallbackUrl(config) !== null
  )
}

// One JSON call to the provider. `path` may carry a query string; it is used
// for the request only and never appears in an error.
async function call(settings, fetchImpl, method, path, body, timeoutMs) {
  let response
  try {
    response = await fetchImpl(`${settings.baseUrl}${AUTH_PATH}${path}`, {
      method,
      headers: {
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new ProviderError("unreachable", { retryable: true })
  }
  const status = response.status
  if (status === 429 || status >= 500)
    throw new ProviderError("provider_unavailable", { retryable: true })
  if (status < 200 || status >= 300)
    throw new ProviderError("provider_rejected")
  let json
  try {
    const text = await response.text()
    if (text.length > MAX_BODY) throw new Error("large")
    json = JSON.parse(text)
  } catch {
    throw new ProviderError("bad_response", { retryable: true })
  }
  if (!json || typeof json !== "object") throw new ProviderError("bad_response")
  if (String(json.code) !== "200") {
    const providerCode = String(json.code)
    throw new ProviderError(
      "provider_rejected",
      PROVIDER_CODES.has(providerCode) ? { providerCode } : {}
    )
  }
  return json.data
}

export function createProvider(
  settings,
  {
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = REQUEST_TIMEOUT_MS,
    now = Date.now,
    nonce = () => randomBytes(16).toString("hex"),
    scope = DEFAULT_SCOPE,
  } = {}
) {
  return {
    scope,
    // -> { authCode, expiresInMs }
    async createAuthCode() {
      const fields = {
        appCode: settings.appCode,
        scope,
        timestamp: String(now()),
        nonce: nonce(),
      }
      const data = await call(
        settings,
        fetchImpl,
        "POST",
        "/createMiniappAuthCode",
        {
          ...fields,
          timestamp: Number(fields.timestamp),
          sign: signRequest(fields, settings.secretKey),
        },
        timeoutMs
      )
      const seconds = Number(data?.authCodeExpireSeconds)
      if (
        !data ||
        typeof data.authCode !== "string" ||
        !AUTH_CODE.test(data.authCode) ||
        !Number.isFinite(seconds) ||
        seconds <= 0
      )
        throw new ProviderError("bad_response")
      // The lifetime is the returned seconds, capped by the earlier valid
      // expireTime (epoch ms) when present. Malformed or past values fail.
      let expiresInMs = seconds * 1000
      if (data.expireTime !== undefined && data.expireTime !== null) {
        const expireAt = Number(data.expireTime)
        const remaining = expireAt - now()
        if (
          typeof data.expireTime === "boolean" ||
          !Number.isSafeInteger(expireAt) ||
          remaining <= 0
        )
          throw new ProviderError("bad_response")
        expiresInMs = Math.min(expiresInMs, remaining)
      }
      return { authCode: data.authCode, expiresInMs }
    },
    // Exchanges the callback's accessToken (sent as the `code` argument) for
    // the validated address. Returns { address } in lowercase and nothing else.
    async userAuthInfo(accessToken) {
      const data = await call(
        settings,
        fetchImpl,
        "GET",
        `/userAuthInfo?code=${encodeURIComponent(accessToken)}`,
        null,
        timeoutMs
      )
      const info = decryptUserInfo(data, settings.secretKey)
      if (info.appCode !== settings.appCode)
        throw new ProviderError("app_mismatch")
      const granted = info.scope ?? ""
      if (typeof granted !== "string" || granted !== scope)
        throw new ProviderError("scope_mismatch")
      if (
        typeof info.address !== "string" ||
        !ADDRESS.test(info.address) ||
        ZERO_ADDRESS.test(info.address)
      )
        throw new ProviderError("bad_address")
      return { address: info.address.toLowerCase() }
    },
  }
}
