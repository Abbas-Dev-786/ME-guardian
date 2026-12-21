#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import {
  AUTH_PATH,
  ProviderError,
  createProvider,
} from "../web/server/me-pass/provider.mjs";

// ME Pass issuance check (plan/ME-PASS-CONTRACT.md section 1).
// Question answered: can ME Guardian obtain a short-lived authorization code?
//
//   node scripts/test-me-pass-auth.mjs                       offline, no network
//   node --env-file=.env scripts/test-me-pass-auth.mjs --live  one real signed POST
//
// Live mode reads GUARDIAN_ME_PASS_APP_CODE and GUARDIAN_ME_PASS_SECRET_KEY
// from the process environment only. Secrets are never accepted as arguments.
// Output is limited to mode, status, lifetime and a short failure category.
// The authorization code is discarded after validation and never printed.
//
// Exit codes: 0 issued, 1 check failed, 2 usage or configuration error.

export const BASE_URL = "https://mepassportal-open.mec.me/api/portal";
export const CREATE_URL = `${BASE_URL}${AUTH_PATH}/createMiniappAuthCode`;
export const CHECK_SCOPE = "user_info";
export const APP_CODE_SETTING = "GUARDIAN_ME_PASS_APP_CODE";
export const SECRET_SETTING = "GUARDIAN_ME_PASS_SECRET_KEY";
const BASE_URL_SETTING = "GUARDIAN_ME_PASS_BASE_URL";

const DUMMY_APP_CODE = "OFFLINE_DUMMY_APP";
const DUMMY_SECRET = "offline-dummy-secret-not-real";
const APP_CODE = /^[A-Za-z0-9_.-]{1,128}$/;
const PLACEHOLDER =
  /^(?:change[-_ ]?me|replace[-_ ]?me|placeholder|your[-_ ].*|todo|tbd|xxx+|\*+|<.*>|\$\{.*\}|dummy|example|secret|null|undefined)$/i;

// Short categories for documented provider codes. No provider message text.
const FAILURES = {
  CUSTOMER00001: "provider_parameter_error",
  CUSTOMER30001: "check_app_code_environment",
  CUSTOMER30002: "check_secret_and_signing_inputs",
  CUSTOMER30003: "authorization_unavailable_for_application",
  CUSTOMER20010: "authorization_code_problem",
  CUSTOMER20011: "authorization_code_problem",
  CUSTOMER20012: "authorization_code_problem",
  CUSTOMER20013: "authorization_code_problem",
  CUSTOMER20014: "authorization_code_problem",
  CUSTOMER20016: "authorization_code_problem",
  CUSTOMER20020: "authorization_code_problem",
  CUSTOMER20021: "authorization_code_problem",
};

const syntheticFetch = async () =>
  new Response(
    JSON.stringify({
      code: "200",
      data: { authCode: "SYNTHETIC-OFFLINE-CODE", authCodeExpireSeconds: 300 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const unusable = (value) =>
  typeof value !== "string" ||
  value.trim() === "" ||
  PLACEHOLDER.test(value.trim());

// Maps a thrown error (and the observed transport facts) to a short category.
function categorize(error, seen) {
  if (error instanceof ProviderError) {
    if (error.providerCode && Object.hasOwn(FAILURES, error.providerCode))
      return FAILURES[error.providerCode];
    if (seen.redirected) return "redirect_refused";
    if (seen.timedOut) return "timeout";
    if (error.code === "unreachable") return "network_failure";
    if (error.code === "provider_unavailable") return "provider_unavailable";
    if (error.code === "bad_response") return "malformed_or_expired_response";
    return "provider_rejected";
  }
  return "unexpected_failure";
}

export async function runCheck({
  argv = process.argv.slice(2),
  env = process.env,
  fetch: fetchImpl,
  now = Date.now,
  nonce,
  timeoutMs,
  baseUrl = BASE_URL,
  stdout = (line) => process.stdout.write(`${line}\n`),
  stderr = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const finish = (code, lines, to = stdout) => {
    for (const line of lines) to(line);
    return code;
  };
  let live = false;
  for (const arg of argv) {
    if (arg === "--live") live = true;
    else
      return finish(
        2,
        [
          "status: refused",
          "failure: unsupported_argument (only --live is accepted)",
        ],
        stderr,
      );
  }
  const mode = live ? "live" : "offline";
  if (baseUrl !== BASE_URL || (env && env[BASE_URL_SETTING] !== undefined))
    return finish(
      2,
      [`mode: ${mode}`, "status: refused", "failure: base_url_not_allowed"],
      stderr,
    );

  let appCode = DUMMY_APP_CODE;
  let secretKey = DUMMY_SECRET;
  if (live) {
    appCode = env?.[APP_CODE_SETTING];
    secretKey = env?.[SECRET_SETTING];
    const missing = [];
    if (unusable(appCode) || !APP_CODE.test(appCode.trim()))
      missing.push(APP_CODE_SETTING);
    if (unusable(secretKey) || secretKey.length < 8)
      missing.push(SECRET_SETTING);
    if (missing.length)
      return finish(
        2,
        [
          `mode: ${mode}`,
          "status: not_run",
          `failure: missing_or_placeholder_setting ${missing.join(" ")}`,
        ],
        stderr,
      );
    appCode = appCode.trim();
  }

  const transport = fetchImpl ?? (live ? globalThis.fetch : syntheticFetch);
  const seen = { requests: 0, redirected: false, timedOut: false };
  // Guard: one request only, to the fixed URL, POST only, no redirects followed.
  const guarded = async (url, init) => {
    if (
      seen.requests > 0 ||
      url !== CREATE_URL ||
      init?.method !== "POST" ||
      init?.redirect !== "manual"
    )
      throw new Error("refused");
    seen.requests += 1;
    try {
      const response = await transport(url, init);
      if (response.status >= 300 && response.status < 400)
        seen.redirected = true;
      return response;
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError")
        seen.timedOut = true;
      throw error;
    }
  };

  const options = { fetch: guarded, now, scope: CHECK_SCOPE };
  if (nonce) options.nonce = nonce;
  if (timeoutMs) options.timeoutMs = timeoutMs;
  try {
    const provider = createProvider(
      { appCode, secretKey, baseUrl: BASE_URL },
      options,
    );
    const { expiresInMs } = await provider.createAuthCode();
    // The authCode is discarded here; only its lifetime is reported.
    return finish(0, [
      `mode: ${mode}`,
      "status: issued",
      `lifetime_seconds: ${Math.floor(expiresInMs / 1000)}`,
      ...(live
        ? ["note: phone authorization and token exchange remain unverified"]
        : ["note: offline synthetic response, provider not contacted"]),
    ]);
  } catch (error) {
    return finish(
      1,
      [
        `mode: ${mode}`,
        "status: failed",
        `failure: ${categorize(error, seen)}`,
      ],
      stderr,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await runCheck();
}
