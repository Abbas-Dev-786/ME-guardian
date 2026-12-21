// OS-backed secret storage for the Guardian MCP login profile.
//
// No native dependencies. Each platform shells out to the tool the OS already
// ships, and the secret value only ever travels on the child's stdin, never in
// argv, environment variables, logs or error messages:
//
//   macOS    /usr/bin/security -i   (commands, including the hex-encoded
//                                    secret, are read from stdin)
//   Windows  PowerShell + DPAPI     (CurrentUser scope; ciphertext is kept in
//                                    a file under the profile directory)
//   Linux    secret-tool            (libsecret; `store` reads the secret from
//                                    stdin)
//
// If the platform store is not usable, the store degrades to `kind: "memory"`
// with `persistent: false` (session only). Plaintext is never written to disk.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const SERVICE_NAME = "guardian-agent-mcp";
const EXEC_TIMEOUT_MS = 15_000;
const MAX_SECRET_LENGTH = 8192;
const NAME_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export class SecretStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SecretStoreError";
    this.code = code;
  }
}

/** Per-user configuration directory for the MCP profile and DPAPI blobs. */
export function defaultProfileDir({
  platform = process.platform,
  env = process.env,
  home = homedir(),
} = {}) {
  if (platform === "win32") {
    const base = env.APPDATA || path.win32.join(home, "AppData", "Roaming");
    return path.win32.join(base, "guardian-agent-mcp");
  }
  if (platform === "darwin") {
    return path.posix.join(
      home,
      "Library",
      "Application Support",
      "guardian-agent-mcp",
    );
  }
  const xdg = env.XDG_CONFIG_HOME;
  const base =
    xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, ".config");
  return path.posix.join(base, "guardian-agent-mcp");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Atomic, user-only file write: temp file (mode 0600) in the same dir, fsync, rename. */
export async function writeFileAtomic(file, data) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    let attempt = 0;
    for (;;) {
      try {
        await rename(tmp, file);
        return;
      } catch (error) {
        // Windows reports transient EPERM/EBUSY while another handle is open.
        const transient = ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
        if (!transient || attempt >= 8) throw error;
        attempt += 1;
        await sleep(15 * attempt);
      }
    }
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

function defaultExec(file, args, { input, timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr });
        if (typeof error.code === "number" && !error.killed) {
          return resolve({ code: error.code, stdout, stderr });
        }
        // Spawn failure (ENOENT), timeout or signal: surface only the code.
        const failure = new Error("command_failed");
        failure.code = typeof error.code === "string" ? error.code : "EXEC";
        reject(failure);
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

function assertName(name) {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new SecretStoreError("invalid_secret_name", "Invalid secret name.");
  }
}

function assertValue(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_SECRET_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new SecretStoreError("invalid_secret_value", "Invalid secret value.");
  }
}

function fail(code, detail) {
  // Messages carry a stable code and exit status only: never argv, stdin or output.
  return new SecretStoreError(
    "secret_store_error",
    `Secret store ${code} failed${detail ? ` (${detail})` : ""}.`,
  );
}

/** Run a store command; map spawn failures to a code that never carries input. */
async function run(exec, file, args, options, operation) {
  try {
    return await exec(file, args, options);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "EXEC";
    const failure = fail(operation, code);
    failure.unavailable = code === "ENOENT" || code === "EACCES";
    throw failure;
  }
}

function toHex(value) {
  return Buffer.from(value, "utf8").toString("hex");
}

function fromHex(hex) {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) {
    throw fail("decode");
  }
  return Buffer.from(hex, "hex").toString("utf8");
}

function quoteSecurityArg(value) {
  // `security -i` parses double-quoted words. Names are validated to a safe set.
  return `"${value}"`;
}

function macBackend(exec) {
  const security = "/usr/bin/security";
  const read = async (name) => {
    const result = await run(
      exec,
      security,
      ["find-generic-password", "-s", SERVICE_NAME, "-a", name, "-w"],
      {},
      "read",
    );
    if (result.code === 0) return fromHex(String(result.stdout).trim());
    // 44: errSecItemNotFound.
    if (result.code === 44) return null;
    throw fail("read", `exit ${result.code}`);
  };
  return {
    kind: "keychain",
    async probe() {
      const result = await run(exec, security, ["help"], {}, "probe");
      // `security help` exits non-zero on some versions; only a spawn failure matters.
      void result;
    },
    get: read,
    async set(name, value) {
      const line = `add-generic-password -U -s ${quoteSecurityArg(SERVICE_NAME)} -a ${quoteSecurityArg(name)} -w ${quoteSecurityArg(toHex(value))}\n`;
      const result = await run(
        exec,
        security,
        ["-i"],
        { input: line },
        "write",
      );
      if (result.code !== 0) throw fail("write", `exit ${result.code}`);
      // `security -i` can report errors on stderr while exiting 0: verify.
      const stored = await read(name);
      if (stored !== value) throw fail("write", "verification");
    },
    async delete(name) {
      const result = await run(
        exec,
        security,
        ["delete-generic-password", "-s", SERVICE_NAME, "-a", name],
        {},
        "delete",
      );
      if (result.code !== 0 && result.code !== 44) {
        throw fail("delete", `exit ${result.code}`);
      }
    },
  };
}

function linuxBackend(exec) {
  const tool = "secret-tool";
  const attrs = (name) => ["service", SERVICE_NAME, "account", name];
  return {
    kind: "libsecret",
    async probe() {
      const result = await run(
        exec,
        tool,
        ["lookup", ...attrs("__probe__")],
        {},
        "probe",
      );
      // Exit 1 with empty stderr is a clean "not found". Anything else (no
      // D-Bus session, locked/absent keyring daemon) means unusable.
      if (
        result.code !== 0 &&
        (result.code !== 1 || String(result.stderr ?? "").trim())
      ) {
        const failure = fail("probe", `exit ${result.code}`);
        failure.unavailable = true;
        throw failure;
      }
    },
    async get(name) {
      const result = await run(
        exec,
        tool,
        ["lookup", ...attrs(name)],
        {},
        "read",
      );
      if (result.code === 0) return String(result.stdout).replace(/\r?\n$/, "");
      if (result.code === 1 && !String(result.stderr ?? "").trim()) return null;
      throw fail("read", `exit ${result.code}`);
    },
    async set(name, value) {
      const result = await run(
        exec,
        tool,
        ["store", "--label=Guardian agent MCP", ...attrs(name)],
        { input: value },
        "write",
      );
      if (result.code !== 0) throw fail("write", `exit ${result.code}`);
    },
    async delete(name) {
      const result = await run(
        exec,
        tool,
        ["clear", ...attrs(name)],
        {},
        "delete",
      );
      if (result.code !== 0 && result.code !== 1) {
        throw fail("delete", `exit ${result.code}`);
      }
    },
  };
}

const PROTECT_SCRIPT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  "$in=[Console]::In.ReadToEnd().Trim();$b=[Convert]::FromBase64String($in);" +
  "$o=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser');" +
  "[Console]::Out.Write([Convert]::ToBase64String($o))";
const UNPROTECT_SCRIPT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  "$in=[Console]::In.ReadToEnd().Trim();$b=[Convert]::FromBase64String($in);" +
  "$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');" +
  "[Console]::Out.Write([Convert]::ToBase64String($o))";

function windowsBackend(exec, { env, dir }) {
  const powershell = env.SystemRoot
    ? path.win32.join(
        env.SystemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      )
    : "powershell.exe";
  const base = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
  ];
  const fileFor = (name) =>
    path.win32.join(dir, `${name.replace(/[^A-Za-z0-9_-]/g, "_")}.dpapi`);

  async function protect(value) {
    const result = await run(
      exec,
      powershell,
      [...base, PROTECT_SCRIPT],
      { input: Buffer.from(value, "utf8").toString("base64") },
      "write",
    );
    const out = String(result.stdout ?? "").trim();
    if (result.code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(out)) {
      throw fail("write", `exit ${result.code}`);
    }
    return out;
  }

  return {
    kind: "dpapi",
    async probe() {
      await protect("probe");
    },
    async get(name) {
      let blob;
      try {
        blob = await readFile(fileFor(name), "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw fail("read", error?.code);
      }
      const result = await run(
        exec,
        powershell,
        [...base, UNPROTECT_SCRIPT],
        { input: blob },
        "read",
      );
      const out = String(result.stdout ?? "").trim();
      // An existing blob that will not decrypt is an error, never "absent".
      if (result.code !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(out)) {
        throw fail("read", `exit ${result.code}`);
      }
      return Buffer.from(out, "base64").toString("utf8");
    },
    async set(name, value) {
      const blob = await protect(value);
      await writeFileAtomic(fileFor(name), blob);
    },
    async delete(name) {
      try {
        await unlink(fileFor(name));
      } catch (error) {
        if (error?.code !== "ENOENT") throw fail("delete", error?.code);
      }
    },
  };
}

function memoryBackend() {
  const values = new Map();
  return {
    kind: "memory",
    async get(name) {
      return values.has(name) ? values.get(name) : null;
    },
    async set(name, value) {
      values.set(name, value);
    },
    async delete(name) {
      values.delete(name);
    },
  };
}

/**
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {object} [options.env]
 * @param {(file: string, args: string[], options?: {input?: string}) => Promise<{code:number, stdout:string, stderr:string}>} [options.exec]
 *   Injectable process runner. Receives the secret only in `options.input`.
 * @param {boolean} [options.memoryOnly] Force the session-only store.
 * @param {string} [options.dir] Directory for DPAPI ciphertext files (Windows).
 */
export function createSecretStore({
  platform = process.platform,
  env = process.env,
  exec = defaultExec,
  memoryOnly = false,
  dir,
} = {}) {
  const memory = memoryBackend();
  let platformBackend = null;
  if (!memoryOnly) {
    if (platform === "darwin") platformBackend = macBackend(exec);
    else if (platform === "win32") {
      platformBackend = windowsBackend(exec, {
        env,
        dir:
          dir ??
          path.win32.join(defaultProfileDir({ platform, env }), "secrets"),
      });
    } else if (platform === "linux") platformBackend = linuxBackend(exec);
  }

  let active = platformBackend ?? memory;
  let probing = null;
  const ready = () => {
    if (!platformBackend) return Promise.resolve();
    probing ??= (async () => {
      try {
        await platformBackend.probe();
      } catch {
        active = memory; // Session-only fallback. Never plaintext on disk.
      }
    })();
    return probing;
  };

  const withBackend = async (name, operation) => {
    assertName(name);
    await ready();
    return operation(active);
  };

  return {
    // Reflect the backend in use. Call `ready()` first to settle availability.
    get kind() {
      return active.kind;
    },
    get persistent() {
      return active !== memory;
    },
    ready,
    get: (name) => withBackend(name, (backend) => backend.get(name)),
    set: (name, value) =>
      withBackend(name, (backend) => {
        assertValue(value);
        return backend.set(name, value);
      }),
    delete: (name) => withBackend(name, (backend) => backend.delete(name)),
  };
}
