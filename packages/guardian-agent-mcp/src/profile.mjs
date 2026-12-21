// Per-origin MCP login profile.
//
// Non-secret metadata lives in one JSON file per normalized origin (the file
// name is derived from a hash of the origin, so staging and production never
// mix). The credential token and the agent private key live only in the
// secret store, under names namespaced by the same origin hash.
//
// Updates are serialized across processes with an O_EXCL lock file. The
// mutator always sees the state re-read inside the lock, and `update` can write
// secrets under the same lock, so a stale process cannot restore a credential
// that another process has logged out.
import { createHash, randomBytes } from "node:crypto";
import { readFile, stat, unlink, mkdir, open } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  SecretStoreError,
  createSecretStore,
  defaultProfileDir as defaultDir,
  writeFileAtomic,
} from "./secret-store.mjs";

export const DEFAULT_ORIGIN =
  "https://guardian-verifier.abbasbhp787.workers.dev";
export const PROFILE_VERSION = 1;
export const SECRET_NAMES = Object.freeze(["agent-key", "credential"]);
// A credential issued for a pairing attempt is staged under this name until the
// attempt is confirmed to own the profile, then moved to "credential".
export const STAGED_CREDENTIAL = /^credential-staged-[A-Za-z0-9-]{8,64}$/;

const STATES = new Set(["signed_out", "pending", "connected"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;
const MAX_PROFILE_BYTES = 64 * 1024;
// Defense in depth: refuse to persist anything shaped like a token or key.
const SECRET_SHAPES = /gak_[A-Za-z0-9_-]{8,}|(?:0x)?[0-9a-fA-F]{64}/;

export class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}

export function defaultProfileDir(options) {
  return defaultDir(options);
}

/** Validate and canonicalize a Guardian origin. Throws on untrusted shapes. */
export function normalizeOrigin(value) {
  const invalid = (reason) =>
    new ProfileError("invalid_origin", `Invalid Guardian origin: ${reason}.`);
  if (typeof value !== "string" || !value.trim())
    throw invalid("expected a URL string");
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw invalid("not a valid URL");
  }
  if (url.username || url.password)
    throw invalid("credentials are not allowed");
  if (url.search || url.hash)
    throw invalid("query and fragment are not allowed");
  if (url.pathname !== "/") throw invalid("a path is not allowed");
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && loopback) return url.origin;
  throw invalid("https is required (http is allowed only for loopback)");
}

function isoDate(value) {
  return (
    typeof value === "string" &&
    value.length <= 40 &&
    !Number.isNaN(Date.parse(value)) &&
    /^\d{4}-\d{2}-\d{2}T/.test(value)
  );
}

function safeText(value, max) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function validatePending(value, origin) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { attemptId, humanCode, verificationUrl, expiresAt, intervalSeconds } =
    value;
  if (!safeText(attemptId, 200) || !safeText(humanCode, 32)) return null;
  if (!isoDate(expiresAt)) return null;
  if (
    !Number.isInteger(intervalSeconds) ||
    intervalSeconds < 1 ||
    intervalSeconds > 3600
  ) {
    return null;
  }
  let url;
  try {
    url = new URL(verificationUrl);
  } catch {
    return null;
  }
  // The link is shown to the user and may be opened: it must stay on our origin.
  if (url.origin !== origin || url.username || url.password) return null;
  return {
    attemptId,
    humanCode,
    verificationUrl: url.href,
    expiresAt,
    intervalSeconds,
  };
}

/**
 * Validate a profile document and return a canonical copy (unknown fields are
 * dropped), or null when the shape is invalid.
 */
function validateProfile(raw, origin) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== PROFILE_VERSION) return null;
  if (!STATES.has(raw.state)) return null;
  if (raw.origin !== origin) return null;
  if (!isoDate(raw.updatedAt)) return null;
  const out = {
    version: PROFILE_VERSION,
    state: raw.state,
    origin,
    updatedAt: raw.updatedAt,
  };
  if (raw.chainId !== undefined) {
    if (!Number.isSafeInteger(raw.chainId) || raw.chainId <= 0) return null;
    out.chainId = raw.chainId;
  }
  for (const key of ["vault", "signer"]) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string" || !ADDRESS.test(raw[key])) return null;
    out[key] = raw[key];
  }
  if (raw.mandateId !== undefined) {
    if (typeof raw.mandateId !== "string" || !/^\d{1,78}$/.test(raw.mandateId))
      return null;
    out.mandateId = raw.mandateId;
  }
  if (raw.scopes !== undefined) {
    if (
      !Array.isArray(raw.scopes) ||
      raw.scopes.length > 16 ||
      !raw.scopes.every(
        (scope) =>
          typeof scope === "string" && /^[a-z][a-z_]{0,31}$/.test(scope),
      ) ||
      new Set(raw.scopes).size !== raw.scopes.length
    ) {
      return null;
    }
    out.scopes = [...raw.scopes];
  }
  if (raw.credentialId !== undefined) {
    if (!safeText(raw.credentialId, 200)) return null;
    out.credentialId = raw.credentialId;
  }
  if (raw.expiresAt !== undefined) {
    if (!isoDate(raw.expiresAt)) return null;
    out.expiresAt = raw.expiresAt;
  }
  const pending = validatePending(raw.pending, origin);
  if (pending === null) return null;
  if (pending) out.pending = pending;
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // Unknown: rely on age.
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function createProfileStore({
  origin = DEFAULT_ORIGIN,
  dir,
  secretStore,
  now = Date.now,
  lockTimeoutMs = 10_000,
  lockStaleMs = 30_000,
  lockRetryMs = 20,
} = {}) {
  const normalized = normalizeOrigin(origin);
  const originId = createHash("sha256")
    .update(normalized)
    .digest("hex")
    .slice(0, 32);
  const root = dir ?? defaultDir();
  const profilePath = path.join(root, `profile-${originId}.json`);
  const lockPath = `${profilePath}.lock`;
  const breakPath = `${lockPath}.break`;
  const store =
    secretStore ?? createSecretStore({ dir: path.join(root, "secrets") });

  const secretKey = (name) => {
    if (!SECRET_NAMES.includes(name) && !STAGED_CREDENTIAL.test(name)) {
      throw new ProfileError("invalid_secret_name", "Unknown secret name.");
    }
    return `${originId}:${name}`;
  };

  // ---- metadata -----------------------------------------------------------

  /** @returns {Promise<{profile: object|null, corrupt?: string}>} */
  async function load() {
    let text;
    try {
      const info = await stat(profilePath);
      if (info.size > MAX_PROFILE_BYTES)
        return { profile: null, corrupt: "too_large" };
      text = await readFile(profilePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { profile: null };
      return { profile: null, corrupt: "unreadable" };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { profile: null, corrupt: "invalid_json" };
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      "version" in parsed &&
      parsed.version !== PROFILE_VERSION
    ) {
      return { profile: null, corrupt: "unsupported_version" };
    }
    const profile = validateProfile(parsed, normalized);
    return profile ? { profile } : { profile: null, corrupt: "invalid_shape" };
  }

  // ---- cross-process lock -------------------------------------------------

  async function readLockInfo() {
    try {
      const info = await stat(lockPath);
      let holder = null;
      try {
        holder = JSON.parse(await readFile(lockPath, "utf8"));
      } catch {
        // Empty or partial: judged by age only.
      }
      return { mtimeMs: info.mtimeMs, holder };
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  /** Remove the lock if its holder is gone. Returns true when it may be retried at once. */
  async function breakIfStale() {
    const seen = await readLockInfo();
    if (!seen) return true;
    const aged = Date.now() - seen.mtimeMs > lockStaleMs;
    const sameHost = seen.holder?.host === hostname();
    const dead = sameHost && !pidAlive(seen.holder?.pid);
    if (!aged && !dead) return false;

    // Serialize breakers so a second breaker cannot delete a lock that a new
    // owner created right after the first breaker removed the stale one.
    let guard;
    try {
      guard = await open(breakPath, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const info = await stat(breakPath);
        if (Date.now() - info.mtimeMs > lockStaleMs) await unlink(breakPath);
      } catch {
        // Gone already.
      }
      return false;
    }
    try {
      const current = await readLockInfo();
      if (!current) return true;
      const sameLock =
        (current.holder?.token ?? null) === (seen.holder?.token ?? null) &&
        current.mtimeMs === seen.mtimeMs;
      if (sameLock) await unlink(lockPath).catch(() => {});
      return true;
    } finally {
      await guard.close().catch(() => {});
      await unlink(breakPath).catch(() => {});
    }
  }

  async function withLock(task) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const token = randomBytes(16).toString("hex");
    const deadline = Date.now() + lockTimeoutMs;
    for (;;) {
      let handle;
      try {
        handle = await open(lockPath, "wx", 0o600);
      } catch (error) {
        // Windows reports EPERM/EBUSY while a just-released lock is delete-pending.
        const contended =
          error?.code === "EEXIST" ||
          (process.platform === "win32" &&
            ["EPERM", "EBUSY", "EACCES"].includes(error?.code));
        if (!contended) throw error;
        if (error.code === "EEXIST" && (await breakIfStale())) continue;
        if (Date.now() >= deadline) {
          throw new ProfileError(
            "lock_timeout",
            "Timed out waiting for the Guardian profile lock.",
          );
        }
        await sleep(lockRetryMs + Math.floor(Math.random() * lockRetryMs));
        continue;
      }
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            host: hostname(),
            token,
            createdAt: Date.now(),
          }),
        );
      } finally {
        await handle.close();
      }
      break;
    }
    try {
      return await task();
    } finally {
      try {
        const current = await readLockInfo();
        if (current?.holder?.token === token) await unlink(lockPath);
      } catch {
        // Best effort: a stale lock is recovered by the next caller.
      }
    }
  }

  // ---- public API ---------------------------------------------------------

  function signedOutCorrupt(reason) {
    return {
      version: PROFILE_VERSION,
      state: "signed_out",
      origin: normalized,
      updatedAt: null,
      corrupt: true,
      corruptReason: reason,
    };
  }

  async function read() {
    const { profile, corrupt } = await load();
    if (corrupt) return signedOutCorrupt(corrupt);
    return profile;
  }

  async function writeProfile(next) {
    const validated = validateProfile(
      {
        ...next,
        version: PROFILE_VERSION,
        origin: normalized,
        updatedAt: new Date(now()).toISOString(),
      },
      normalized,
    );
    if (!validated) {
      throw new ProfileError(
        "invalid_profile",
        "Profile update has an invalid shape.",
      );
    }
    const text = `${JSON.stringify(validated, null, 2)}\n`;
    if (SECRET_SHAPES.test(text)) {
      throw new ProfileError(
        "invalid_profile",
        "Profile metadata must not contain secrets.",
      );
    }
    await writeFileAtomic(profilePath, text);
    return validated;
  }

  /**
   * Run `mutator(current|null)` under the cross-process lock and persist the
   * result. Throw from the mutator to abort (nothing is written). `options.secrets`
   * maps secret names to a value (set) or null (delete) and is applied under the
   * same lock, only after the mutator accepted the latest state.
   */
  async function update(mutator, options = {}) {
    if (typeof mutator !== "function") {
      throw new ProfileError(
        "invalid_profile",
        "update requires a mutator function.",
      );
    }
    const staticSecrets =
      typeof options.secrets === "function"
        ? []
        : Object.entries(options.secrets ?? {});
    for (const [name] of staticSecrets) secretKey(name);
    return withLock(async () => {
      const { profile, corrupt } = await load();
      if (corrupt === "unsupported_version") {
        throw new ProfileError(
          "unsupported_version",
          "The stored profile was written by a newer version. Upgrade guardian-agent-mcp.",
        );
      }
      const next = await mutator(profile ? structuredClone(profile) : null);
      if (!next || typeof next !== "object") {
        throw new ProfileError(
          "invalid_profile",
          "Mutator must return the next profile.",
        );
      }
      // `secrets` may be a function of (next, current) so the secrets written
      // can depend on what the mutator decided, under the same lock.
      const secrets =
        typeof options.secrets === "function"
          ? Object.entries(options.secrets(next, profile) ?? {})
          : staticSecrets;
      for (const [name] of secrets) secretKey(name);
      // Previous values, so a failure restores the prior credential instead of
      // deleting access the owner still has.
      const applied = [];
      try {
        for (const [name, value] of secrets) {
          const previous = await store.get(secretKey(name)).catch(() => null);
          if (value === null) await store.delete(secretKey(name));
          else await store.set(secretKey(name), value);
          applied.push([name, previous]);
        }
        return await writeProfile(next);
      } catch (error) {
        for (const [name, previous] of applied.reverse()) {
          if (name === "agent-key") continue;
          if (previous === null || previous === undefined)
            await store.delete(secretKey(name)).catch(() => {});
          else await store.set(secretKey(name), previous).catch(() => {});
        }
        throw error;
      }
    });
  }

  async function clear({ keepSigner = true } = {}) {
    await withLock(async () => {
      const { profile, corrupt } = await load();
      if (corrupt === "unsupported_version") {
        throw new ProfileError(
          "unsupported_version",
          "The stored profile was written by a newer version.",
        );
      }
      const next = {
        version: PROFILE_VERSION,
        state: "signed_out",
        origin: normalized,
      };
      if (keepSigner && profile?.signer) next.signer = profile.signer;
      // Disable local use first, then drop the secrets.
      await writeProfile(next);
      await store.delete(secretKey("credential"));
      if (!keepSigner) await store.delete(secretKey("agent-key"));
    });
  }

  const getSecret = async (name) => store.get(secretKey(name));
  const setSecret = (name, value) =>
    withLock(() => store.set(secretKey(name), value));
  const deleteSecret = (name) => withLock(() => store.delete(secretKey(name)));

  const signerUnavailable = (why) =>
    new ProfileError(
      "signer_unavailable",
      `The local agent signer is unavailable: ${why}.`,
    );

  /** Read the agent key. Distinguishes absent (null) from unreadable (throws). */
  async function loadKey() {
    let key;
    try {
      key = await store.get(secretKey("agent-key"));
    } catch {
      throw signerUnavailable("the stored key could not be read");
    }
    if (key === null) return null;
    if (!PRIVATE_KEY.test(key))
      throw signerUnavailable("the stored key is malformed");
    return key;
  }

  async function ensureSigner() {
    await store.ready?.();
    return withLock(async () => {
      const existing = await loadKey();
      if (existing) {
        return {
          address: privateKeyToAccount(existing).address,
          created: false,
        };
      }
      // A durable store that lost the key of an enrolled signer must not be
      // quietly replaced: the vault trusts the old address.
      const { profile } = await load();
      if (
        store.persistent &&
        profile?.signer &&
        profile.state !== "signed_out"
      ) {
        throw signerUnavailable("the key for the enrolled signer is missing");
      }
      const key = generatePrivateKey();
      try {
        await store.set(secretKey("agent-key"), key);
        if ((await store.get(secretKey("agent-key"))) !== key)
          throw new Error("verify");
      } catch {
        throw signerUnavailable("the new key could not be stored");
      }
      return { address: privateKeyToAccount(key).address, created: true };
    });
  }

  async function getAccount() {
    await store.ready?.();
    const key = await loadKey();
    return key ? privateKeyToAccount(key) : null;
  }

  return {
    origin: normalized,
    // Reflect the active store; await `ready()` first to settle availability.
    get storageKind() {
      return store.kind;
    },
    get persistent() {
      return store.persistent;
    },
    ready: () => store.ready?.() ?? Promise.resolve(),
    read,
    update,
    clear,
    getSecret,
    setSecret,
    deleteSecret,
    ensureSigner,
    getAccount,
  };
}

export { SecretStoreError };
