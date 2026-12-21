import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { privateKeyToAccount } from "viem/accounts";
import { createGuardianAgent } from "./client.mjs";

// Connection manager for the Guardian agent MCP server.
//
// It decides, for every tool call, whether the server talks to Guardian with
// (1) the legacy environment configuration, (2) a stored profile created by
// `login`, or (3) nothing yet (signed out). Nothing here touches the network,
// generates a key or opens a browser until a login is requested explicitly.
// Secrets (agent key, gak_ credential, pairing device code) are never returned
// from any method and never passed to `log`.

export const ALL_SCOPES = ["status", "proposals", "payments"];
export const DEFAULT_SCOPES = ["status"];
export const ONCHAIN_NOTE =
  "This does not revoke the on-chain mandate. Revoking the agent's mandate is a separate owner action in the Guardian owner console.";
export const MEMORY_WARNING =
  "No OS credential store is available, so the signer key and sign-in are kept in memory for this session only. After a restart the signer must be re-paired.";

const MAX_POLL_MS = 30_000;
const MIN_POLL_MS = 1_000;
const MAX_CONSECUTIVE_ERRORS = 5;

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const CREDENTIAL_RE = /^gak_[A-Za-z0-9_-]{43}$/;

// Which legacy variables are set. `GUARDIAN_URL`, `GUARDIAN_VAULT`,
// `GUARDIAN_CREDENTIAL` and a key (either variable) must all be present.
export function legacyEnvState(env = process.env) {
  const present = {
    GUARDIAN_URL: Boolean(env.GUARDIAN_URL),
    GUARDIAN_VAULT: Boolean(env.GUARDIAN_VAULT),
    GUARDIAN_CREDENTIAL: Boolean(env.GUARDIAN_CREDENTIAL),
    GUARDIAN_AGENT_KEY: Boolean(
      env.GUARDIAN_AGENT_KEY || env.GUARDIAN_AGENT_KEY_FILE,
    ),
  };
  const names = Object.keys(present);
  const missing = names
    .filter((name) => !present[name])
    .map((name) =>
      name === "GUARDIAN_AGENT_KEY"
        ? "GUARDIAN_AGENT_KEY or GUARDIAN_AGENT_KEY_FILE"
        : name,
    );
  const count = names.filter((name) => present[name]).length;
  if (count === 0) return { mode: "none", missing };
  if (count === names.length) return { mode: "legacy", missing: [] };
  return { mode: "partial", missing };
}

export function incompleteLegacyError(missing) {
  const error = new Error(
    `Set ${missing.join(", ")} (incomplete GUARDIAN_* configuration; not falling back to a saved sign-in). Set all of GUARDIAN_URL, GUARDIAN_VAULT, GUARDIAN_CREDENTIAL and a key, or remove them all and use guardian_login.`,
  );
  error.code = "incomplete_configuration";
  return error;
}

function legacyAccount(env) {
  const value = env.GUARDIAN_AGENT_KEY_FILE
    ? readFileSync(env.GUARDIAN_AGENT_KEY_FILE, "utf8").trim()
    : (env.GUARDIAN_AGENT_KEY || "").trim();
  if (!KEY_RE.test(value))
    throw new Error(
      "Set GUARDIAN_AGENT_KEY or GUARDIAN_AGENT_KEY_FILE to the agent's private key",
    );
  return privateKeyToAccount(value);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function normalizeScopes(scopes) {
  const list = Array.isArray(scopes) && scopes.length ? scopes : DEFAULT_SCOPES;
  for (const scope of list)
    if (!ALL_SCOPES.includes(scope))
      throw new Error(
        `Unknown scope "${String(scope).slice(0, 32)}". Use: ${ALL_SCOPES.join(", ")}`,
      );
  return ALL_SCOPES.filter((s) => s === "status" || list.includes(s));
}

const iso = (ms) => new Date(ms).toISOString();
const errorCode = (error) => (error && typeof error.code === "string" ? error.code : "error");

export function createConnectionManager({
  env = process.env,
  profileStore,
  pairing,
  createAgent = createGuardianAgent,
  now = Date.now,
  openBrowser,
  log = () => {},
  sleep = defaultSleep,
} = {}) {
  let cached = null; // { key, agent }
  let legacy = null; // { agent, account }
  let attempt = null; // the one local pairing attempt
  let lastLogin = null; // outcome of the last finished attempt, in memory only

  const storage = () => ({
    kind: profileStore?.storageKind ?? "unknown",
    persistent: Boolean(profileStore?.persistent),
  });
  const memoryOnly = () => Boolean(profileStore) && profileStore.persistent === false;

  const safeLog = (message) => {
    try {
      log(String(message));
    } catch {}
  };

  function legacyConnection() {
    const state = legacyEnvState(env);
    if (state.mode === "partial") throw incompleteLegacyError(state.missing);
    if (state.mode !== "legacy") return null;
    if (!legacy) {
      const account = legacyAccount(env);
      legacy = {
        account,
        agent: createAgent({
          baseUrl: env.GUARDIAN_URL,
          vault: env.GUARDIAN_VAULT,
          credential: env.GUARDIAN_CREDENTIAL,
          account,
          chainId: Number(env.GUARDIAN_CHAIN_ID || 400),
        }),
      };
    }
    return legacy;
  }

  function legacyStatus(conn) {
    return {
      state: "connected",
      mode: "legacy",
      origin: env.GUARDIAN_URL,
      vault: conn.agent.vault ?? env.GUARDIAN_VAULT,
      chainId: Number(env.GUARDIAN_CHAIN_ID || 400),
      signer: conn.account.address,
      storage: { kind: "environment", persistent: true },
    };
  }

  function profileStatus(profile, extra = {}) {
    return {
      mode: "profile",
      origin: profile?.origin ?? profileStore.origin,
      vault: profile?.vault,
      chainId: profile?.chainId,
      mandateId: profile?.mandateId,
      signer: profile?.signer,
      scopes: profile?.scopes,
      credentialId: profile?.credentialId,
      expiresAt: profile?.expiresAt,
      storage: storage(),
      ...(memoryOnly() ? { storageWarning: MEMORY_WARNING } : {}),
      ...extra,
    };
  }

  function pendingView() {
    if (!attempt) return null;
    return {
      verificationUrl: attempt.verificationUrl,
      humanCode: attempt.humanCode,
      expiresAt: iso(attempt.expiresAtMs),
    };
  }

  async function resolve() {
    const conn = legacyConnection();
    if (conn)
      return { mode: "legacy", agent: conn.agent, status: legacyStatus(conn) };
    if (!profileStore)
      return {
        mode: "signed_out",
        status: { state: "signed_out", mode: "signed_out" },
      };
    const profile = await profileStore.read();
    const signedOut = (state, extra = {}) => ({
      mode: "signed_out",
      status: profileStatus(profile, {
        state,
        mode: "signed_out",
        ...extra,
      }),
    });
    if (!profile || profile.state === "signed_out") {
      return attempt
        ? signedOut("pending", { pending: pendingView() })
        : signedOut("signed_out");
    }
    if (profile.state === "pending")
      return signedOut("pending", { pending: pendingView() ?? profile.pending });
    if (profile.state !== "connected") return signedOut("signed_out");
    if (profile.origin !== profileStore.origin) return signedOut("signed_out");
    if (profile.expiresAt && Date.parse(profile.expiresAt) <= now())
      return signedOut("expired", {
        message: "The Guardian sign-in expired. Call guardian_login to reconnect.",
      });
    const key = [
      profile.credentialId,
      profile.updatedAt,
      profile.vault,
      profile.signer,
      profile.expiresAt,
    ].join("|");
    if (cached?.key === key)
      return {
        mode: "profile",
        agent: cached.agent,
        status: profileStatus(profile, { state: "connected", mode: "profile" }),
      };
    cached = null;
    const credential = await profileStore.getSecret("credential");
    const account = await profileStore.getAccount();
    if (!credential || !account || !CREDENTIAL_RE.test(credential))
      return signedOut("signed_out", {
        reason: "credential_unavailable",
        message: memoryOnly()
          ? `The sign-in was kept in memory only and is gone. ${MEMORY_WARNING} Call guardian_login.`
          : "The stored sign-in or signer key is not available. Call guardian_login.",
      });
    if (profile.signer && account.address.toLowerCase() !== profile.signer.toLowerCase())
      return signedOut("signed_out", {
        reason: "signer_mismatch",
        message: "The stored signer does not match this sign-in. Call guardian_login.",
      });
    const agent = createAgent({
      baseUrl: profile.origin,
      vault: profile.vault,
      credential,
      account,
      chainId: profile.chainId ?? 400,
    });
    cached = { key, agent };
    return {
      mode: "profile",
      agent,
      status: profileStatus(profile, { state: "connected", mode: "profile" }),
    };
  }

  // ---- login ---------------------------------------------------------

  function pendingResult(extra = {}) {
    return {
      state: "pending",
      verificationUrl: attempt.verificationUrl,
      humanCode: attempt.humanCode,
      signer: attempt.signer,
      expiresAt: iso(attempt.expiresAtMs),
      ...extra,
      ...(memoryOnly()
        ? { storageWarning: MEMORY_WARNING, storage: storage() }
        : {}),
      message: `Open the verification link, check that the code is ${attempt.humanCode} and the signer is ${attempt.signer}, then approve. Call guardian_status to see progress. Only approve a request you started.`,
    };
  }

  async function login({ scopes, deviceLabel, openBrowser: open = false } = {}) {
    if (legacyConnection())
      return {
        error: "legacy_mode",
        message:
          "This server is configured with GUARDIAN_* environment variables. Remove them from the MCP client config to use guardian_login.",
      };
    if (!profileStore || !pairing)
      return { error: "login_unavailable", message: "Login is not available." };
    let wanted;
    try {
      wanted = normalizeScopes(scopes);
    } catch (error) {
      return { error: "invalid_scopes", message: error.message };
    }
    const current = await profileStore.read();
    if (
      current?.state === "connected" &&
      current.origin === profileStore.origin &&
      (!current.expiresAt || Date.parse(current.expiresAt) > now()) &&
      wanted.every((s) => (current.scopes ?? []).includes(s))
    ) {
      const { status } = await resolve();
      return { ...status, state: "connected", message: "Already connected." };
    }
    if (attempt && !attempt.cancelled && !attempt.done && now() < attempt.expiresAtMs)
      return pendingResult({ reused: true });

    let signer;
    try {
      signer = (await profileStore.ensureSigner()).address;
    } catch (error) {
      return {
        error: errorCode(error) === "signer_unavailable" ? "signer_unavailable" : errorCode(error),
        message:
          errorCode(error) === "signer_unavailable"
            ? "A stored agent key exists but cannot be read, so no new key was created. Unlock the credential store and try again."
            : "Could not prepare the local signer.",
      };
    }

    let started;
    try {
      started = await pairing.start({
        signer,
        deviceLabel: deviceLabel || `${hostname()} (guardian-agent-mcp)`,
        scopes: wanted,
      });
    } catch (error) {
      const code = errorCode(error);
      return code === "pairing_unavailable"
        ? {
            error: "pairing_unavailable",
            message:
              "This Guardian deployment does not support browser sign-in yet (pairing routes are not available).",
          }
        : { error: code, message: error?.message || "Could not start sign-in." };
    }

    const expiresAtMs = Date.parse(started.expiresAt);
    const controller = new AbortController();
    const created = {
      id: randomUUID(),
      deviceCode: started.deviceCode,
      humanCode: started.humanCode,
      verificationUrl: started.verificationUrl,
      expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : now() + 600_000,
      intervalSeconds: started.intervalSeconds,
      signer,
      scopes: wanted,
      controller,
      cancelled: false,
      done: false,
      promise: null,
    };
    attempt = created;
    lastLogin = null;
    try {
      await profileStore.update((cur) =>
        cur?.state === "connected" && Date.parse(cur.expiresAt ?? "") > now()
          ? cur
          : {
              version: 1,
              state: "pending",
              origin: profileStore.origin,
              signer,
              scopes: wanted,
              pending: {
                attemptId: created.id,
                humanCode: created.humanCode,
                verificationUrl: created.verificationUrl,
                expiresAt: iso(created.expiresAtMs),
                intervalSeconds: created.intervalSeconds,
              },
              updatedAt: iso(now()),
            },
      );
    } catch (error) {
      safeLog(`could not save pending sign-in: ${error?.message}`);
    }

    let browserOpened = false;
    if (open && openBrowser) {
      try {
        await openBrowser(created.verificationUrl);
        browserOpened = true;
      } catch (error) {
        safeLog(`could not open the browser: ${error?.message}`);
      }
    }
    created.promise = poll(created).catch((error) => {
      safeLog(`sign-in polling stopped: ${error?.message}`);
    });
    return pendingResult({ browserOpened });
  }

  async function finish(a, outcome, { clearPending = true } = {}) {
    if (a.done) return;
    a.done = true;
    lastLogin = { attemptId: a.id, ...outcome };
    if (attempt === a) attempt = null;
    if (!clearPending) return;
    try {
      await profileStore.update((cur) =>
        cur?.state === "pending" && cur.pending?.attemptId === a.id
          ? {
              version: 1,
              state: "signed_out",
              origin: profileStore.origin,
              ...(cur.signer ? { signer: cur.signer } : {}),
              updatedAt: iso(now()),
            }
          : cur,
      );
    } catch (error) {
      safeLog(`could not clear pending sign-in: ${error?.message}`);
    }
  }

  async function poll(a) {
    let interval = Math.min(
      MAX_POLL_MS,
      Math.max(MIN_POLL_MS, (Number(a.intervalSeconds) || 5) * 1000),
    );
    let failures = 0;
    const signChallenge = async (challenge) => {
      const account = await profileStore.getAccount();
      if (!account || account.address.toLowerCase() !== a.signer.toLowerCase())
        throw new Error("The local signer is not available");
      return account.signMessage({ message: challenge.message });
    };
    while (!a.cancelled) {
      if (now() >= a.expiresAtMs)
        return finish(a, { state: "expired", message: "The sign-in request expired." });
      await sleep(interval, a.controller.signal);
      if (a.cancelled) return;
      let result;
      try {
        result = await pairing.exchange({
          deviceCode: a.deviceCode,
          signer: a.signer,
          signChallenge,
        });
        failures = 0;
      } catch (error) {
        const code = errorCode(error);
        if (code === "pairing_unavailable")
          return finish(a, {
            state: "error",
            error: "pairing_unavailable",
            message: "This Guardian deployment does not support browser sign-in yet.",
          });
        failures += 1;
        if (failures >= MAX_CONSECUTIVE_ERRORS)
          return finish(a, {
            state: "error",
            error: code,
            message: "Sign-in stopped after repeated errors. Call guardian_login again.",
          });
        const wait = Number(error?.retryAfter) > 0 ? Number(error.retryAfter) * 1000 : interval * 2;
        interval = Math.min(MAX_POLL_MS, Math.max(interval, wait));
        continue;
      }
      switch (result.status) {
        case "pending":
          interval = Math.min(MAX_POLL_MS, Math.round(interval * 1.2));
          break;
        case "slow_down":
          interval = Math.min(
            MAX_POLL_MS * 2,
            Math.max(interval + 5000, (Number(result.intervalSeconds) || 0) * 1000),
          );
          break;
        case "denied":
          return finish(a, { state: "denied", message: "The owner denied the sign-in." });
        case "expired":
          return finish(a, { state: "expired", message: "The sign-in request expired." });
        case "consumed":
          return finish(a, {
            state: "consumed",
            message: "This sign-in was already used. Call guardian_login again.",
          });
        case "approved":
          return complete(a, result);
        default:
          return finish(a, { state: "error", error: "invalid_response", message: "Unexpected sign-in response." });
      }
    }
  }

  async function complete(a, result) {
    if (!CREDENTIAL_RE.test(result.credential || ""))
      return finish(a, {
        state: "error",
        error: "invalid_response",
        message: "Guardian returned an invalid credential.",
      });
    if (a.cancelled) return;
    await profileStore.setSecret("credential", result.credential);
    let stored = false;
    try {
      await profileStore.update((cur) => {
        if (a.cancelled || cur?.state !== "pending" || cur.pending?.attemptId !== a.id)
          return cur;
        stored = true;
        return {
          version: 1,
          state: "connected",
          origin: profileStore.origin,
          chainId: result.chainId,
          vault: result.vault,
          mandateId: result.mandateId,
          signer: a.signer,
          scopes: result.scopes ?? a.scopes,
          credentialId: result.credentialId,
          expiresAt: result.expiresAt,
          updatedAt: iso(now()),
        };
      });
    } catch {
      await profileStore.deleteSecret("credential").catch(() => {});
      return finish(a, { state: "error", error: "storage", message: "Could not save the sign-in." }, { clearPending: false });
    }
    if (!stored) {
      // A logout or a newer attempt won the race: do not resurrect a credential.
      await profileStore.deleteSecret("credential").catch(() => {});
      return finish(a, { state: "cancelled", message: "The sign-in was cancelled." }, { clearPending: false });
    }
    cached = null;
    return finish(a, { state: "connected", message: "Connected." }, { clearPending: false });
  }

  async function cancelLogin() {
    const a = attempt;
    if (!a) return false;
    a.cancelled = true;
    a.controller.abort();
    await finish(a, { state: "cancelled", message: "The sign-in was cancelled." });
    return true;
  }

  async function waitForLogin() {
    const a = attempt;
    if (a?.promise) await a.promise;
    return lastLogin;
  }

  // ---- status --------------------------------------------------------

  async function liveCheck(profile) {
    if (!pairing || profile?.state !== "connected") return undefined;
    let credential = null;
    try {
      credential = await profileStore.getSecret("credential");
    } catch {}
    if (!credential) return "unavailable";
    try {
      const live = await pairing.connection({ credential });
      return { valid: true, status: live?.status ?? "active", vault: live?.vault, mandateId: live?.mandateId, scopes: live?.scopes, expiresAt: live?.expiresAt };
    } catch (error) {
      const code = errorCode(error);
      if (code === "network") return "unreachable";
      if (error?.status === 401 || error?.status === 403) return "rejected";
      if (code === "pairing_unavailable") return "unavailable";
      return "unreachable";
    }
  }

  async function status() {
    const resolved = await resolve();
    const out = { ...resolved.status };
    if (resolved.mode === "profile") {
      const live = await liveCheck(await profileStore.read());
      if (live !== undefined) out.live = live;
    }
    if (lastLogin && resolved.mode !== "profile") out.lastLogin = lastLogin;
    return out;
  }

  // ---- logout --------------------------------------------------------

  async function logout() {
    if (legacyConnection())
      return {
        error: "legacy_mode",
        message:
          "This server is configured with GUARDIAN_* environment variables. Remove them from the MCP client config to disconnect.",
      };
    if (!profileStore)
      return { state: "signed_out", alreadySignedOut: true, remoteRevocation: "not_needed", note: ONCHAIN_NOTE };
    if (attempt) await cancelLogin();
    const profile = await profileStore.read();
    let credential = null;
    try {
      credential = await profileStore.getSecret("credential");
    } catch {}
    cached = null;
    if (!profile && !credential)
      return {
        state: "signed_out",
        alreadySignedOut: true,
        remoteRevocation: "not_needed",
        signerKept: true,
        note: ONCHAIN_NOTE,
      };
    // Local use stops first, whatever the network says.
    await profileStore.clear({ keepSigner: true });
    await profileStore.deleteSecret("credential").catch(() => {});
    let remoteRevocation = "not_needed";
    let message = "Signed out on this device. The signer key was kept.";
    if (credential && pairing) {
      try {
        const reply = await pairing.disconnect({ credential });
        remoteRevocation = reply?.revoked === false ? "not_found" : "revoked";
      } catch (error) {
        if (error?.status === 401 || error?.status === 403) {
          remoteRevocation = "already_invalid";
        } else {
          remoteRevocation = "pending";
          message =
            "Signed out on this device, but Guardian could not be reached to revoke this device's credential. Revoke it from the Guardian owner console" +
            (profile?.credentialId ? ` (credential ${profile.credentialId})` : "") +
            ".";
        }
      }
    }
    return {
      state: "signed_out",
      alreadySignedOut: false,
      remoteRevocation,
      signerKept: true,
      message,
      note: ONCHAIN_NOTE,
    };
  }

  return { resolve, login, status, logout, cancelLogin, waitForLogin };
}

// Wraps an agent supplied directly (the pre-login API) as a legacy connection.
export function legacyConnectionFromAgent(agent) {
  const status = {
    state: "connected",
    mode: "legacy",
    vault: agent.vault,
    storage: { kind: "environment", persistent: true },
  };
  const unsupported = (what) => ({
    error: "legacy_mode",
    message: `This server uses a fixed agent configuration, so ${what} is not available.`,
  });
  return {
    resolve: async () => ({ mode: "legacy", agent, status }),
    login: async () => unsupported("guardian_login"),
    status: async () => status,
    logout: async () => unsupported("guardian_logout"),
  };
}
