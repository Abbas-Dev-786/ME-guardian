import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_ORIGIN,
  createProfileStore,
  defaultProfileDir,
  normalizeOrigin,
} from "../packages/guardian-agent-mcp/src/profile.mjs";
import { createSecretStore } from "../packages/guardian-agent-mcp/src/secret-store.mjs";

const profileModule = pathToFileURL(
  path.resolve("packages/guardian-agent-mcp/src/profile.mjs"),
).href;
const SECRET = "gak_TESTSECRET0123456789abcdef";
const VAULT = "0x2222222222222222222222222222222222222222";
const SIGNER = "0x3333333333333333333333333333333333333333";

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "guardian-profile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const memoryStore = () => createSecretStore({ memoryOnly: true });

async function allFileText(dir) {
  const parts = [];
  for (const entry of await readdir(dir, {
    withFileTypes: true,
    recursive: true,
  })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath ?? entry.path, entry.name);
      parts.push(await readFile(file, "utf8"));
    }
  }
  return parts.join("\n");
}

const connected = (origin, extra = {}) => ({
  state: "connected",
  origin,
  chainId: 400,
  vault: VAULT,
  mandateId: "2",
  signer: SIGNER,
  scopes: ["status", "payments"],
  credentialId: "cred-1",
  expiresAt: "2030-01-01T00:00:00.000Z",
  ...extra,
});

// ---- origin ----------------------------------------------------------------

test("normalizeOrigin accepts https and loopback http only", () => {
  assert.equal(normalizeOrigin(DEFAULT_ORIGIN), DEFAULT_ORIGIN);
  assert.equal(normalizeOrigin("https://Example.com/"), "https://example.com");
  assert.equal(
    normalizeOrigin("http://localhost:8787"),
    "http://localhost:8787",
  );
  assert.equal(
    normalizeOrigin("http://127.0.0.1:3000/"),
    "http://127.0.0.1:3000",
  );
  assert.equal(normalizeOrigin("http://[::1]:3000"), "http://[::1]:3000");
  assert.equal(normalizeOrigin("https://localhost"), "https://localhost");
});

test("normalizeOrigin rejects untrusted shapes", () => {
  for (const bad of [
    "http://example.com",
    "http://localhost.evil.com",
    "https://user:pass@example.com",
    "https://user@example.com",
    "https://example.com/path",
    "https://example.com/api/",
    "https://example.com?x=1",
    "https://example.com/#frag",
    "ftp://example.com",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "example.com",
    "",
    "   ",
    null,
    undefined,
    42,
    {},
  ]) {
    assert.throws(
      () => normalizeOrigin(bad),
      { code: "invalid_origin" },
      String(bad),
    );
  }
});

test("createProfileStore rejects an invalid origin and defaults to production", async (t) => {
  const dir = await tempDir(t);
  assert.throws(
    () =>
      createProfileStore({
        origin: "http://evil.example",
        dir,
        secretStore: memoryStore(),
      }),
    {
      code: "invalid_origin",
    },
  );
  assert.equal(
    createProfileStore({ dir, secretStore: memoryStore() }).origin,
    DEFAULT_ORIGIN,
  );
});

test("defaultProfileDir follows platform conventions", () => {
  assert.equal(
    defaultProfileDir({
      platform: "win32",
      env: { APPDATA: "C:\\Users\\a\\AppData\\Roaming" },
      home: "C:\\Users\\a",
    }),
    "C:\\Users\\a\\AppData\\Roaming\\guardian-agent-mcp",
  );
  assert.equal(
    defaultProfileDir({ platform: "darwin", env: {}, home: "/Users/a" }),
    "/Users/a/Library/Application Support/guardian-agent-mcp",
  );
  assert.equal(
    defaultProfileDir({
      platform: "linux",
      env: { XDG_CONFIG_HOME: "/x/cfg" },
      home: "/home/a",
    }),
    "/x/cfg/guardian-agent-mcp",
  );
  assert.equal(
    defaultProfileDir({ platform: "linux", env: {}, home: "/home/a" }),
    "/home/a/.config/guardian-agent-mcp",
  );
});

// ---- per-origin isolation -----------------------------------------------------

test("profiles and secrets are isolated per origin in a shared directory", async (t) => {
  const dir = await tempDir(t);
  const secretStore = memoryStore();
  const prod = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore,
  });
  const staging = createProfileStore({
    origin: "https://staging.example",
    dir,
    secretStore,
  });

  await prod.update(() => connected("https://prod.example"), {
    secrets: { credential: SECRET },
  });
  assert.equal((await prod.read()).state, "connected");
  assert.equal(await staging.read(), null);
  assert.equal(await staging.getSecret("credential"), null);

  const a = await prod.ensureSigner();
  const b = await staging.ensureSigner();
  assert.notEqual(a.address, b.address);
  assert.equal((await prod.ensureSigner()).address, a.address);
  assert.equal(await prod.getSecret("credential"), SECRET);

  await staging.clear({ keepSigner: false });
  assert.equal((await prod.read()).state, "connected");
  assert.equal((await prod.getAccount()).address, a.address);
  assert.equal(await staging.getAccount(), null);
});

test("a profile file for another origin is treated as corrupt, not trusted", async (t) => {
  const dir = await tempDir(t);
  const prod = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  const staging = createProfileStore({
    origin: "https://staging.example",
    dir,
    secretStore: memoryStore(),
  });
  await prod.update(() => connected("https://prod.example"));
  await staging.update(() => ({ state: "signed_out" }));
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 2);
  // Copy each document over the other: neither store may trust the foreign origin.
  const [a, b] = await Promise.all(
    files.map((name) => readFile(path.join(dir, name), "utf8")),
  );
  await writeFile(path.join(dir, files[0]), b);
  await writeFile(path.join(dir, files[1]), a);
  for (const store of [prod, staging]) {
    const read = await store.read();
    assert.equal(read.state, "signed_out");
    assert.equal(read.corrupt, true);
  }
});
// ---- metadata and secrets ------------------------------------------------------

test("metadata round-trips, is written 0600, and never holds secrets", async (t) => {
  const dir = await tempDir(t);
  const secretStore = memoryStore();
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore,
    now: () => Date.parse("2030-02-03T04:05:06Z"),
  });
  const next = await store.update(
    () =>
      connected("https://prod.example", {
        token: SECRET,
        privateKey: `0x${"ab".repeat(32)}`,
      }),
    { secrets: { credential: SECRET } },
  );
  assert.equal(next.updatedAt, "2030-02-03T04:05:06.000Z");
  assert.equal(next.token, undefined);
  const { address } = await store.ensureSigner();
  const key = await store.getSecret("agent-key");

  const files = await readdir(dir);
  const metadata = files.find((name) => name.endsWith(".json"));
  const text = await readFile(path.join(dir, metadata), "utf8");
  assert.ok(!text.includes(SECRET));
  assert.ok(!text.includes(key));
  assert.ok(!text.includes(key.slice(2)));
  assert.ok(!(await allFileText(dir)).includes(SECRET));
  assert.deepEqual((await store.read()).scopes, ["status", "payments"]);
  assert.ok(address);
  if (process.platform !== "win32") {
    const { mode } = await import("node:fs/promises").then((fs) =>
      fs.stat(path.join(dir, metadata)),
    );
    assert.equal(mode & 0o777, 0o600);
  }
  assert.ok(!files.some((name) => name.endsWith(".tmp")));
});

test("update refuses to persist anything shaped like a secret", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  await assert.rejects(
    store.update(() =>
      connected("https://prod.example", { credentialId: SECRET }),
    ),
    (error) =>
      error.code === "invalid_profile" && !error.message.includes(SECRET),
  );
  await assert.rejects(
    store.update(() =>
      connected("https://prod.example", {
        credentialId: `0x${"cd".repeat(32)}`,
      }),
    ),
    { code: "invalid_profile" },
  );
  assert.equal(await store.read(), null);
});

test("update validates the shape of every field", async (t) => {
  const dir = await tempDir(t);
  const origin = "https://prod.example";
  const store = createProfileStore({ origin, dir, secretStore: memoryStore() });
  const pending = {
    attemptId: "a1",
    humanCode: "ABCD-1234",
    verificationUrl: "https://prod.example/connect/mcp?code=ABCD-1234",
    expiresAt: "2030-01-01T00:00:00.000Z",
    intervalSeconds: 5,
  };
  assert.equal(
    (await store.update(() => ({ state: "pending", signer: SIGNER, pending })))
      .pending.humanCode,
    "ABCD-1234",
  );
  for (const bad of [
    { state: "bogus" },
    { state: "connected", vault: "0x123" },
    { state: "connected", chainId: -1 },
    { state: "connected", chainId: "400" },
    { state: "connected", mandateId: "two" },
    { state: "connected", scopes: ["status", "status"] },
    { state: "connected", scopes: "status" },
    { state: "connected", expiresAt: "tomorrow" },
    {
      state: "pending",
      pending: { ...pending, verificationUrl: "https://evil.example/connect" },
    },
    { state: "pending", pending: { ...pending, intervalSeconds: 0 } },
    { state: "pending", pending: "x" },
  ]) {
    await assert.rejects(
      store.update(() => bad),
      { code: "invalid_profile" },
      JSON.stringify(bad),
    );
  }
  assert.equal((await store.read()).state, "pending");
});

// ---- corrupt files -------------------------------------------------------------

test("corrupt, oversized and wrong-version files read as signed out and never throw", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  await store.update(() => ({ state: "signed_out" }));
  const file = path.join(
    dir,
    (await readdir(dir)).find((name) => name.endsWith(".json")),
  );

  for (const [content, reason] of [
    ["{not json", "invalid_json"],
    ["", "invalid_json"],
    ["[]", "invalid_shape"],
    [
      JSON.stringify({
        version: 1,
        state: "connected",
        origin: "https://prod.example",
        updatedAt: "x",
      }),
      "invalid_shape",
    ],
    [
      JSON.stringify({
        version: 1,
        state: "connected",
        origin: "https://other.example",
        updatedAt: "2030-01-01T00:00:00Z",
      }),
      "invalid_shape",
    ],
    [
      JSON.stringify({ version: 99, state: "connected" }),
      "unsupported_version",
    ],
    [" ".repeat(70 * 1024), "too_large"],
  ]) {
    await writeFile(file, content);
    const read = await store.read();
    assert.equal(read.state, "signed_out", reason);
    assert.equal(read.corrupt, true, reason);
    assert.equal(read.corruptReason, reason);
  }

  // A corrupt file can be recovered by a fresh login ...
  await writeFile(file, "{not json");
  const seen = [];
  await store.update((current) => {
    seen.push(current);
    return { state: "signed_out" };
  });
  assert.deepEqual(seen, [null]);
  assert.equal((await store.read()).corrupt, undefined);

  // ... but a newer-version file is not overwritten.
  await writeFile(file, JSON.stringify({ version: 99 }));
  await assert.rejects(
    store.update(() => ({ state: "signed_out" })),
    { code: "unsupported_version" },
  );
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 99);
});

// ---- concurrency and locking -------------------------------------------------------

test("concurrent async updates in one process are serialized", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  await Promise.all(
    Array.from({ length: 25 }, () =>
      store.update((current) => ({
        state: "signed_out",
        chainId: (current?.chainId ?? 0) + 1,
      })),
    ),
  );
  assert.equal((await store.read()).chainId, 25);
  assert.ok(!(await readdir(dir)).some((name) => name.includes(".lock")));
});

test("concurrent updates from several processes are serialized", async (t) => {
  const dir = await tempDir(t);
  const workers = 4;
  const perWorker = 8;
  const script = `
    const [dir, url, count] = process.argv.slice(1);
    const { createProfileStore } = await import(url);
    const store = createProfileStore({ origin: "https://prod.example", dir, secretStore: undefined, lockTimeoutMs: 20000 });
    for (let i = 0; i < Number(count); i += 1) {
      await store.update((c) => ({ state: "signed_out", chainId: (c?.chainId ?? 0) + 1 }));
    }
  `;
  await Promise.all(
    Array.from(
      { length: workers },
      () =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              script,
              dir,
              profileModule,
              String(perWorker),
            ],
            {
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          let stderr = "";
          child.stderr.on("data", (chunk) => (stderr += chunk));
          child.on("exit", (code) =>
            code === 0
              ? resolve()
              : reject(new Error(`worker failed: ${stderr}`)),
          );
          child.on("error", reject);
        }),
    ),
  );
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  assert.equal((await store.read()).chainId, workers * perWorker);
});

function lockPathFor(dir) {
  return readdir(dir).then((names) =>
    names.find((name) => name.endsWith(".json")),
  );
}

async function findLockPath(dir, store) {
  await store.update(() => ({ state: "signed_out" }));
  const json = await lockPathFor(dir);
  return path.join(dir, `${json}.lock`);
}

test("a lock left by a dead process is recovered", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
    lockTimeoutMs: 3000,
  });
  const lock = await findLockPath(dir, store);
  const dead = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", ""]);
    child.on("exit", () => resolve(child.pid));
  });
  await writeFile(
    lock,
    JSON.stringify({
      pid: dead,
      host: hostname(),
      token: "dead",
      createdAt: Date.now(),
    }),
  );
  const next = await store.update(() => ({ state: "signed_out", chainId: 7 }));
  assert.equal(next.chainId, 7);
  assert.ok(
    !(await readdir(dir)).some(
      (name) => name.endsWith(".lock") || name.endsWith(".break"),
    ),
  );
});

test("an old lock with a live pid or unreadable content is recovered by age", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
    lockStaleMs: 1000,
    lockTimeoutMs: 3000,
  });
  const lock = await findLockPath(dir, store);
  const old = new Date(Date.now() - 60_000);
  for (const content of [
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: "old",
      createdAt: 1,
    }),
    "",
    "garbage",
    JSON.stringify({ pid: 1, host: "some-other-host", token: "remote" }),
  ]) {
    await writeFile(lock, content);
    await utimes(lock, old, old);
    await store.update(() => ({ state: "signed_out", chainId: 9 }));
    assert.equal((await store.read()).chainId, 9);
  }
});

test("a fresh lock held by a live process is respected until it times out", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
    lockTimeoutMs: 250,
    lockStaleMs: 60_000,
  });
  const lock = await findLockPath(dir, store);
  await writeFile(
    lock,
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: "live",
      createdAt: Date.now(),
    }),
  );
  let ran = false;
  await assert.rejects(
    store.update(() => {
      ran = true;
      return { state: "signed_out" };
    }),
    { code: "lock_timeout" },
  );
  assert.equal(ran, false);
  assert.ok(
    (await readFile(lock, "utf8")).includes('"live"'),
    "live lock is left in place",
  );
});

test("a stale process cannot restore a logged-out credential", async (t) => {
  const dir = await tempDir(t);
  const origin = "https://prod.example";
  const secretStore = memoryStore();
  const stale = createProfileStore({ origin, dir, secretStore });
  const other = createProfileStore({ origin, dir, secretStore });

  const attempt = "attempt-1";
  await stale.update(() => ({
    state: "pending",
    signer: SIGNER,
    pending: {
      attemptId: attempt,
      humanCode: "ABCD-1234",
      verificationUrl: `${origin}/connect/mcp`,
      expiresAt: "2030-01-01T00:00:00.000Z",
      intervalSeconds: 5,
    },
  }));
  // Another process logs out while the first is still polling for approval.
  await other.clear();
  assert.equal((await other.read()).state, "signed_out");

  // The stale poller now finishes: its mutator sees the latest state and aborts.
  await assert.rejects(
    stale.update(
      (current) => {
        if (
          current?.state !== "pending" ||
          current.pending?.attemptId !== attempt
        ) {
          throw new Error("login superseded");
        }
        return connected(origin);
      },
      { secrets: { credential: SECRET } },
    ),
    /login superseded/,
  );
  assert.equal((await stale.read()).state, "signed_out");
  assert.equal(await stale.getSecret("credential"), null);
});

test("clear signs out, drops the credential, and keeps or removes the signer", async (t) => {
  const dir = await tempDir(t);
  const origin = "https://prod.example";
  const store = createProfileStore({ origin, dir, secretStore: memoryStore() });
  const { address } = await store.ensureSigner();
  await store.update(() => connected(origin, { signer: address }), {
    secrets: { credential: SECRET },
  });
  await store.clear();
  const after = await store.read();
  assert.equal(after.state, "signed_out");
  assert.equal(after.signer, address);
  assert.equal(after.vault, undefined);
  assert.equal(await store.getSecret("credential"), null);
  assert.equal((await store.getAccount()).address, address);
  await store.clear();
  await store.clear({ keepSigner: false });
  assert.equal(await store.getAccount(), null);
  assert.equal((await store.read()).signer, undefined);
});

test("a failed secret write does not leave metadata or a credential behind", async (t) => {
  const dir = await tempDir(t);
  const backing = memoryStore();
  const flaky = {
    kind: "memory",
    persistent: false,
    get: (name) => backing.get(name),
    delete: (name) => backing.delete(name),
    set: async () => {
      throw new Error(`boom ${SECRET}`);
    },
  };
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: flaky,
  });
  await assert.rejects(
    store.update(() => connected("https://prod.example"), {
      secrets: { credential: SECRET },
    }),
  );
  assert.equal(await store.read(), null);
});

test("unknown secret names are rejected", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  await assert.rejects(store.getSecret("../x"), {
    code: "invalid_secret_name",
  });
  await assert.rejects(store.setSecret("other", "v"), {
    code: "invalid_secret_name",
  });
  await assert.rejects(
    store.update(() => ({ state: "signed_out" }), { secrets: { nope: "v" } }),
    {
      code: "invalid_secret_name",
    },
  );
});

// ---- signer ------------------------------------------------------------------------

test("ensureSigner creates once, then reuses the same key", async (t) => {
  const dir = await tempDir(t);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: memoryStore(),
  });
  assert.equal(await store.getAccount(), null);
  const first = await store.ensureSigner();
  assert.equal(first.created, true);
  assert.match(first.address, /^0x[0-9a-fA-F]{40}$/);
  const second = await store.ensureSigner();
  assert.deepEqual(second, { address: first.address, created: false });
  assert.equal((await store.getAccount()).address, first.address);
});

test("concurrent ensureSigner callers end up with one key", async (t) => {
  const dir = await tempDir(t);
  const secretStore = memoryStore();
  const stores = Array.from({ length: 5 }, () =>
    createProfileStore({ origin: "https://prod.example", dir, secretStore }),
  );
  const results = await Promise.all(
    stores.map((store) => store.ensureSigner()),
  );
  assert.equal(new Set(results.map((r) => r.address)).size, 1);
  assert.equal(results.filter((r) => r.created).length, 1);
});

function unreadableStore(inner) {
  return {
    kind: "keychain",
    persistent: true,
    sets: 0,
    deletes: 0,
    async get() {
      throw new Error(`cannot unlock ${SECRET}`);
    },
    async set(...args) {
      this.sets += 1;
      return inner.set(...args);
    },
    async delete(...args) {
      this.deletes += 1;
      return inner.delete(...args);
    },
  };
}

test("an unreadable stored key throws signer_unavailable and is never replaced", async (t) => {
  const dir = await tempDir(t);
  const inner = memoryStore();
  const writer = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: inner,
  });
  const { address } = await writer.ensureSigner();
  const locked = unreadableStore(inner);
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore: locked,
  });

  for (const call of [() => store.ensureSigner(), () => store.getAccount()]) {
    await assert.rejects(call(), (error) => {
      assert.equal(error.code, "signer_unavailable");
      assert.ok(!error.message.includes(SECRET));
      return true;
    });
  }
  assert.equal(locked.sets, 0);
  assert.equal(locked.deletes, 0);
  assert.equal((await writer.getAccount()).address, address);
});

test("a malformed stored key is not replaced", async (t) => {
  const dir = await tempDir(t);
  const secretStore = memoryStore();
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore,
  });
  await store.ensureSigner();
  await store.setSecret("agent-key", "not-a-key");
  await assert.rejects(store.ensureSigner(), { code: "signer_unavailable" });
  assert.equal(await store.getSecret("agent-key"), "not-a-key");
});

test("a durable store that lost an enrolled signer's key is not silently replaced", async (t) => {
  const dir = await tempDir(t);
  const inner = memoryStore();
  const secretStore = {
    ...inner,
    kind: "keychain",
    persistent: true,
    get: inner.get,
    set: inner.set,
    delete: inner.delete,
  };
  const store = createProfileStore({
    origin: "https://prod.example",
    dir,
    secretStore,
  });
  await store.update(() => connected("https://prod.example"));
  await assert.rejects(store.ensureSigner(), { code: "signer_unavailable" });
  assert.equal(await store.getSecret("agent-key"), null);
});

// ---- memory fallback ---------------------------------------------------------------

test("memory fallback is explicit, session only, and writes no plaintext secret", async (t) => {
  const dir = await tempDir(t);
  const origin = "https://prod.example";
  const secretStore = createSecretStore({ memoryOnly: true });
  assert.equal(secretStore.kind, "memory");
  assert.equal(secretStore.persistent, false);
  const store = createProfileStore({ origin, dir, secretStore });
  assert.equal(store.storageKind, "memory");
  assert.equal(store.persistent, false);
  await store.update(() => connected(origin), {
    secrets: { credential: SECRET },
  });
  const { address } = await store.ensureSigner();
  const key = await store.getSecret("agent-key");
  const everything = await allFileText(dir);
  assert.ok(!everything.includes(SECRET));
  assert.ok(!everything.includes(key.slice(2)));

  // A new process sees the metadata but not the session-only secrets.
  const restarted = createProfileStore({
    origin,
    dir,
    secretStore: createSecretStore({ memoryOnly: true }),
  });
  assert.equal((await restarted.read()).state, "connected");
  assert.equal(await restarted.getSecret("credential"), null);
  assert.equal(await restarted.getAccount(), null);
  assert.notEqual((await restarted.ensureSigner()).address, address);
});

test("a missing platform tool falls back to memory", async () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const exec = async () => {
      throw Object.assign(new Error("spawn"), { code: "ENOENT" });
    };
    const store = createSecretStore({
      platform,
      exec,
      env: { SystemRoot: "C:\\Windows" },
    });
    await store.set("name", SECRET);
    assert.equal(store.kind, "memory", platform);
    assert.equal(store.persistent, false, platform);
    assert.equal(await store.get("name"), SECRET);
  }
});

test("a linux keyring that is not running falls back to memory", async () => {
  const exec = async () => ({
    code: 1,
    stdout: "",
    stderr: "Cannot autolaunch D-Bus without X11 $DISPLAY",
  });
  const store = createSecretStore({ platform: "linux", exec });
  await store.ready();
  assert.equal(store.kind, "memory");
  assert.equal(store.persistent, false);
});

test("an unknown platform uses memory", () => {
  const store = createSecretStore({ platform: "freebsd" });
  assert.equal(store.kind, "memory");
  assert.equal(store.persistent, false);
});

// ---- platform stores with fake exec ----------------------------------------------------

function recorder(handler) {
  const calls = [];
  const exec = async (file, args, options = {}) => {
    calls.push({ file, args: [...args], input: options.input });
    return handler(file, args, options.input ?? "");
  };
  return { exec, calls };
}

function assertSecretOnlyInInput(calls, secret, encodings = []) {
  const needles = [secret, ...encodings];
  for (const call of calls) {
    const argv = [call.file, ...call.args].join("\u0000");
    for (const needle of needles) {
      assert.ok(
        !argv.includes(needle),
        `secret leaked into argv of ${call.file}`,
      );
    }
  }
}

test("macOS keychain store passes the secret through stdin, not argv", async () => {
  const items = new Map();
  const { exec, calls } = recorder((file, args, input) => {
    if (args[0] === "help") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "-i") {
      const match = /-a "([^"]+)" -w "([0-9a-f]+)"/.exec(input);
      items.set(match[1], match[2]);
      return { code: 0, stdout: "", stderr: "" };
    }
    const account = args[args.indexOf("-a") + 1];
    if (args[0] === "find-generic-password") {
      return items.has(account)
        ? { code: 0, stdout: `${items.get(account)}\n`, stderr: "" }
        : { code: 44, stdout: "", stderr: "could not be found" };
    }
    if (args[0] === "delete-generic-password") {
      return items.delete(account)
        ? { code: 0, stdout: "", stderr: "" }
        : { code: 44, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected ${args[0]}`);
  });
  const store = createSecretStore({ platform: "darwin", exec });
  assert.equal(await store.get("acct"), null);
  await store.set("acct", SECRET);
  assert.equal(store.kind, "keychain");
  assert.equal(store.persistent, true);
  assert.equal(await store.get("acct"), SECRET);
  await store.delete("acct");
  await store.delete("acct");
  assert.equal(await store.get("acct"), null);

  const write = calls.find((call) => call.args[0] === "-i");
  assert.equal(write.file, "/usr/bin/security");
  assert.deepEqual(write.args, ["-i"]);
  assert.ok(write.input.includes(Buffer.from(SECRET).toString("hex")));
  assert.ok(
    !write.input.includes(SECRET),
    "stdin carries only the hex encoding",
  );
  assertSecretOnlyInInput(calls, SECRET, [Buffer.from(SECRET).toString("hex")]);
  assert.ok(calls.every((call) => call !== write || call.input));
});

test("macOS write errors never include the secret", async () => {
  const { exec } = recorder((file, args) =>
    args[0] === "help"
      ? { code: 0, stdout: "", stderr: "" }
      : { code: 1, stdout: SECRET, stderr: SECRET },
  );
  const store = createSecretStore({ platform: "darwin", exec });
  await assert.rejects(store.set("acct", SECRET), (error) => {
    assert.ok(!error.message.includes(SECRET));
    assert.ok(!String(error.stack).includes(SECRET));
    return true;
  });
});

test("Linux secret-tool store passes the secret through stdin, not argv", async () => {
  const items = new Map();
  const { exec, calls } = recorder((file, args, input) => {
    const attrs = args.filter((arg) => !arg.startsWith("--")).slice(1);
    const account = attrs[attrs.indexOf("account") + 1];
    if (args[0] === "lookup") {
      return items.has(account)
        ? { code: 0, stdout: items.get(account), stderr: "" }
        : { code: 1, stdout: "", stderr: "" };
    }
    if (args[0] === "store") {
      items.set(account, input);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "clear") {
      items.delete(account);
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error("unexpected");
  });
  const store = createSecretStore({ platform: "linux", exec });
  assert.equal(await store.get("acct"), null);
  await store.set("acct", SECRET);
  assert.equal(store.kind, "libsecret");
  assert.equal(store.persistent, true);
  assert.equal(await store.get("acct"), SECRET);
  await store.delete("acct");
  assert.equal(await store.get("acct"), null);

  const write = calls.find((call) => call.args[0] === "store");
  assert.equal(write.file, "secret-tool");
  assert.equal(write.input, SECRET);
  assertSecretOnlyInInput(calls, SECRET);
});

test("Linux read failures are errors, not 'absent'", async () => {
  let phase = "probe";
  const exec = async () =>
    phase === "probe"
      ? { code: 1, stdout: "", stderr: "" }
      : { code: 1, stdout: "", stderr: "Cannot get secret of a locked object" };
  const store = createSecretStore({ platform: "linux", exec });
  await store.ready();
  phase = "use";
  await assert.rejects(store.get("acct"), { code: "secret_store_error" });
});

test("Windows DPAPI store passes the secret through stdin and keeps only ciphertext on disk", async (t) => {
  const dir = await tempDir(t);
  const { exec, calls } = recorder((file, args, input) => {
    const script = args.at(-1);
    const bytes = Buffer.from(input.trim(), "base64");
    if (script.includes("::Unprotect")) {
      assert.ok(bytes.toString("utf8").startsWith("ENC:"));
      return {
        code: 0,
        stdout: bytes.subarray(4).toString("base64"),
        stderr: "",
      };
    }
    assert.ok(script.includes("::Protect"));
    return {
      code: 0,
      stdout: Buffer.concat([Buffer.from("ENC:"), bytes]).toString("base64"),
      stderr: "",
    };
  });
  const store = createSecretStore({
    platform: "win32",
    exec,
    env: { SystemRoot: "C:\\Windows" },
    dir,
  });
  assert.equal(await store.get("origin:agent-key"), null);
  await store.set("origin:agent-key", SECRET);
  assert.equal(store.kind, "dpapi");
  assert.equal(store.persistent, true);
  assert.equal(await store.get("origin:agent-key"), SECRET);

  const protectCall = calls.find(
    (call) =>
      call.args.at(-1).includes("::Protect") &&
      call.input !== Buffer.from("probe").toString("base64"),
  );
  assert.equal(
    protectCall.file,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.equal(
    Buffer.from(protectCall.input, "base64").toString("utf8"),
    SECRET,
  );
  assertSecretOnlyInInput(calls, SECRET, [
    Buffer.from(SECRET).toString("base64"),
  ]);

  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const onDisk = await readFile(path.join(dir, files[0]), "utf8");
  assert.ok(!onDisk.includes(SECRET));
  assert.ok(!onDisk.includes(Buffer.from(SECRET).toString("base64")));

  await store.delete("origin:agent-key");
  await store.delete("origin:agent-key");
  assert.equal(await store.get("origin:agent-key"), null);
  assert.deepEqual(await readdir(dir), []);
});

test("Windows DPAPI: an existing blob that will not decrypt is an error, not absent", async (t) => {
  const dir = await tempDir(t);
  let broken = false;
  const { exec } = recorder((file, args, input) => {
    if (broken && args.at(-1).includes("::Unprotect")) {
      return { code: 1, stdout: "", stderr: `bad data ${SECRET}` };
    }
    const bytes = Buffer.from(input.trim(), "base64");
    if (args.at(-1).includes("::Unprotect")) {
      return {
        code: 0,
        stdout: bytes.subarray(4).toString("base64"),
        stderr: "",
      };
    }
    return {
      code: 0,
      stdout: Buffer.concat([Buffer.from("ENC:"), bytes]).toString("base64"),
      stderr: "",
    };
  });
  const secretStore = createSecretStore({
    platform: "win32",
    exec,
    env: {},
    dir,
  });
  const store = createProfileStore({
    origin: "https://prod.example",
    dir: path.join(dir, "profile"),
    secretStore,
  });
  const { address } = await store.ensureSigner();
  broken = true;
  const before = await readdir(dir);
  await assert.rejects(store.ensureSigner(), (error) => {
    assert.equal(error.code, "signer_unavailable");
    assert.ok(!error.message.includes(SECRET));
    return true;
  });
  assert.deepEqual(await readdir(dir), before, "the blob was not replaced");
  assert.ok(address);
});

test("secret store validates names and values", async () => {
  const store = createSecretStore({ memoryOnly: true });
  await assert.rejects(store.get("bad name"), { code: "invalid_secret_name" });
  await assert.rejects(store.set("ok", ""), { code: "invalid_secret_value" });
  await assert.rejects(store.set("ok", "a\nb"), {
    code: "invalid_secret_value",
  });
});
