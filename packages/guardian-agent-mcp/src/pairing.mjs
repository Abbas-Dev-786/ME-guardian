import { getAddress, isAddress } from "viem";
import { z } from "zod";

// Pairing client for the Guardian MCP login flow (plan/MCP-LOGIN.md, phase 3).
//
// SERVER CONTRACT assumed for phase 3 (all bodies JSON, all responses private
// and non-cacheable; errors use the v1 shape { error: string, code: string }):
//
//   POST /api/mcp/pair/start
//     body     { signer, deviceLabel, scopes }
//     200      { deviceCode, humanCode, verificationUrl, expiresAt, intervalSeconds }
//              verificationUrl must be on the same origin as the request.
//
//   POST /api/mcp/pair/exchange
//     body     { deviceCode, signer }               (first call)
//              { deviceCode, signer, signature }    (second call, after a challenge)
//     200      { status: "pending" | "slow_down" | "denied" | "expired" | "consumed",
//                intervalSeconds? }
//              { status: "challenge", challenge: { message, ... } }
//                  The client signs challenge.message with personal_sign
//                  semantics (viem account.signMessage) and POSTs again. The
//                  server verifies that the signature recovers to `signer`.
//                  The message is single-use, purpose-specific and bound to the
//                  attempt, origin, chain, vault, mandate, scopes and expiry.
//              { status: "approved", credential: "gak_...", vault, chainId,
//                mandateId, scopes, credentialId, expiresAt }
//     404/501  pairing is not available on this server.
//     429      rate limited (Retry-After header, or retryAfter seconds in body).
//
//   GET  /api/v1/agent/connection   Authorization: Bearer <credential>
//     200      { vault, chainId, mandateId, signer, scopes, expiresAt, status }
//   POST /api/v1/agent/disconnect   Authorization: Bearer <credential>
//     200      { revoked: boolean }
//
// The client never puts deviceCode or the credential in a URL, an error message
// or a log line, sends no cookies, and refuses every redirect.

export const PAIRING_SCOPES = ["status", "proposals", "payments"];
export const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_LABEL = 64;
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const CREDENTIAL = /^gak_[A-Za-z0-9_-]{43}$/;

export class PairingError extends Error {
  constructor(message, { code = "error", status, retryAfter } = {}) {
    super(message);
    this.name = "PairingError";
    this.code = code;
    this.status = status;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

function checkOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PairingError("Guardian origin is not a valid URL", {
      code: "invalid_origin",
    });
  }
  const local = LOOPBACK.includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new PairingError(
      "Guardian origin must be https (or loopback http) with no path or credentials",
      { code: "invalid_origin" },
    );
  return url.origin;
}

// Removes control characters (including newlines and bidi/format controls),
// collapses whitespace and limits the label to 64 characters.
export function sanitizeDeviceLabel(value, fallback = "Guardian MCP") {
  const cleaned = String(value ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const limited = Array.from(cleaned).slice(0, MAX_LABEL).join("").trim();
  return limited || fallback;
}

const isoDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)));
const address = z.string().refine((v) => isAddress(v, { strict: false }));
const scopeList = z
  .array(z.enum(PAIRING_SCOPES))
  .min(1)
  .max(PAIRING_SCOPES.length);
const interval = z.number().int().min(1).max(300);

const startSchema = z.object({
  deviceCode: z.string().min(16).max(512),
  humanCode: z.string().min(4).max(32),
  verificationUrl: z.string().min(1).max(2048),
  expiresAt: isoDate,
  intervalSeconds: interval,
});

const approvedSchema = z.object({
  status: z.literal("approved"),
  credential: z.string().regex(CREDENTIAL),
  vault: address,
  chainId: z.number().int().positive(),
  mandateId: z.string().regex(/^\d{1,78}$/),
  scopes: scopeList,
  credentialId: z.string().min(1).max(128),
  expiresAt: isoDate,
});

const exchangeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), intervalSeconds: interval.optional() }),
  z.object({
    status: z.literal("slow_down"),
    intervalSeconds: interval.optional(),
  }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({ status: z.literal("consumed") }),
  z.object({
    status: z.literal("challenge"),
    challenge: z
      .object({ message: z.string().min(1).max(4096) })
      .passthrough(),
  }),
  approvedSchema,
]);

const connectionSchema = z.object({
  vault: address,
  chainId: z.number().int().positive(),
  mandateId: z.string().regex(/^\d{1,78}$/),
  signer: address,
  scopes: scopeList,
  expiresAt: isoDate,
  status: z.string().min(1).max(64),
});

const disconnectSchema = z.object({ revoked: z.boolean() });

export function createPairingClient({
  origin,
  fetch: fetcher = globalThis.fetch,
  version = "0",
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const base = checkOrigin(origin);
  if (typeof fetcher !== "function")
    throw new PairingError("A fetch implementation is required", {
      code: "invalid_config",
    });

  function redact(text, secrets) {
    let out = String(text ?? "").replace(/gak_[A-Za-z0-9_-]+/g, "[redacted]");
    for (const secret of secrets)
      if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
    return out;
  }

  // One HTTP exchange. `secrets` are values that must never appear in a
  // thrown message, even when the server echoes them back.
  async function request(method, path, { body, bearer, secrets = [] } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response;
      let text;
      try {
        response = await fetcher(`${base}${path}`, {
          method,
          headers: {
            accept: "application/json",
            "user-agent": `guardian-agent-mcp/${version}`,
            ...(body ? { "content-type": "application/json" } : {}),
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
        text = await readLimited(response);
      } catch (error) {
        if (error instanceof PairingError) throw error;
        if (controller.signal.aborted)
          throw new PairingError("Guardian did not respond in time", {
            code: "timeout",
          });
        throw new PairingError("Could not reach Guardian", { code: "network" });
      }

      const status = response.status;
      if (status >= 300 && status < 400)
        throw new PairingError("Guardian redirected the request; refusing to follow", {
          code: "redirect_refused",
          status,
        });
      if (status === 404 || status === 501)
        throw new PairingError("Guardian pairing is not available on this server", {
          code: "pairing_unavailable",
          status,
        });
      let json;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = undefined;
      }
      if (status === 429) {
        const num = (v) =>
          typeof v === "string" && v.trim() !== "" ? Number(v) : v;
        const seconds = [
          num(response.headers?.get?.("retry-after")),
          num(json?.retryAfter),
        ].find((n) => typeof n === "number" && Number.isFinite(n) && n >= 0);
        throw new PairingError("Guardian is rate limiting pairing requests", {
          code: "rate_limited",
          status,
          retryAfter: Math.min(Math.ceil(seconds ?? 30), 3600),
        });
      }
      if (!(status >= 200 && status < 300)) {
        const reason =
          typeof json?.error === "string"
            ? redact(json.error.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 200), secrets)
            : `Guardian returned ${status}`;
        throw new PairingError(reason, {
          code: typeof json?.code === "string" ? json.code.slice(0, 64) : "error",
          status,
        });
      }
      if (json === undefined || json === null || typeof json !== "object" || Array.isArray(json))
        throw new PairingError("Guardian returned an unreadable response", {
          code: "invalid_response",
          status,
        });
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  async function readLimited(response) {
    const length = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(length) && length > MAX_BODY_BYTES)
      throw new PairingError("Guardian response is too large", {
        code: "invalid_response",
      });
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES)
      throw new PairingError("Guardian response is too large", {
        code: "invalid_response",
      });
    return text;
  }

  function parse(schema, json, what) {
    const result = schema.safeParse(json);
    if (!result.success)
      throw new PairingError(`Guardian returned an unexpected ${what} response`, {
        code: "invalid_response",
      });
    return result.data;
  }

  function trustedVerificationUrl(value) {
    let url;
    try {
      url = new URL(value);
    } catch {
      url = null;
    }
    const local = url && LOOPBACK.includes(url.hostname);
    if (
      !url ||
      url.origin !== base ||
      url.username ||
      url.password ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    )
      throw new PairingError(
        "Guardian returned a verification link outside its own origin; refusing it",
        { code: "untrusted_verification_url" },
      );
    return url.toString();
  }

  async function start({ signer, deviceLabel, scopes } = {}) {
    if (!isAddress(signer || "", { strict: false }))
      throw new PairingError("A signer address is required", {
        code: "invalid_request",
      });
    const wanted = [...new Set(scopes ?? [])];
    if (
      !wanted.length ||
      wanted.some((scope) => !PAIRING_SCOPES.includes(scope))
    )
      throw new PairingError(
        `scopes must be a non-empty subset of ${PAIRING_SCOPES.join(", ")}`,
        { code: "invalid_request" },
      );
    const json = await request("POST", "/api/mcp/pair/start", {
      body: {
        signer: getAddress(signer),
        deviceLabel: sanitizeDeviceLabel(deviceLabel),
        scopes: wanted,
      },
    });
    const data = parse(startSchema, json, "start");
    const verificationUrl = trustedVerificationUrl(data.verificationUrl);
    return { ...data, verificationUrl };
  }

  async function exchange({ deviceCode, signer, signChallenge } = {}) {
    if (typeof deviceCode !== "string" || deviceCode.length < 16)
      throw new PairingError("A device code is required", {
        code: "invalid_request",
      });
    if (!isAddress(signer || "", { strict: false }))
      throw new PairingError("A signer address is required", {
        code: "invalid_request",
      });
    const signerAddress = getAddress(signer);
    const post = async (extra) => {
      const json = await request("POST", "/api/mcp/pair/exchange", {
        body: { deviceCode, signer: signerAddress, ...extra },
        secrets: [deviceCode, extra?.signature],
      });
      return parse(exchangeSchema, json, "exchange");
    };

    let result = await post();
    if (result.status === "challenge") {
      if (typeof signChallenge !== "function")
        throw new PairingError("Guardian asked for proof of the signer but no signer is available", {
          code: "invalid_request",
        });
      let signature;
      try {
        signature = await signChallenge(result.challenge);
      } catch {
        throw new PairingError("The local signer could not sign the pairing challenge", {
          code: "signer_unavailable",
        });
      }
      if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature))
        throw new PairingError("The local signer returned an invalid signature", {
          code: "signer_unavailable",
        });
      result = await post({ signature });
      if (result.status === "challenge")
        throw new PairingError("Guardian asked for a second challenge; refusing", {
          code: "invalid_response",
        });
    }
    const rest = { ...result };
    delete rest.challenge;
    return rest;
  }

  async function connection({ credential } = {}) {
    requireCredential(credential);
    const json = await request("GET", "/api/v1/agent/connection", {
      bearer: credential,
      secrets: [credential],
    });
    return parse(connectionSchema, json, "connection");
  }

  async function disconnect({ credential } = {}) {
    requireCredential(credential);
    const json = await request("POST", "/api/v1/agent/disconnect", {
      bearer: credential,
      secrets: [credential],
    });
    return parse(disconnectSchema, json, "disconnect");
  }

  function requireCredential(credential) {
    if (!CREDENTIAL.test(credential || ""))
      throw new PairingError("An agent credential (gak_...) is required", {
        code: "invalid_request",
      });
  }

  return { origin: base, start, exchange, connection, disconnect };
}
