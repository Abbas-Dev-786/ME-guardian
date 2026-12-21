import assert from "node:assert/strict";
import test from "node:test";
import { withVerificationRpc } from "../web/server/verification/rpc.mjs";
import { RejectedVault } from "../web/server/vaults/platform.mjs";

const now = Date.UTC(2026, 11, 21, 0, 0);
const hash = `0x${"ab".repeat(32)}`;
const config = { profile: "local", chainId: 31337, rpcUrl: "http://primary" };
const env = {
  GUARDIAN_VERIFICATION_BACKUP_RPC_URL: "http://127.0.0.1:8545",
  GUARDIAN_VERIFICATION_CHECKPOINT_BLOCK: "42",
  GUARDIAN_VERIFICATION_CHECKPOINT_HASH: hash,
};
const backup = (changes = {}) => ({
  name: "backup",
  getChainId: async () => 31337,
  getBlock: async (args) =>
    args.blockTag
      ? { number: 45n, hash, timestamp: BigInt(now / 1000) }
      : { hash },
  ...changes,
});

function harness(backupClient = backup(), settings = {}) {
  const calls = [];
  return {
    calls,
    run: (read, unavailable = () => false) =>
      withVerificationRpc({
        config: settings.config || config,
        env: settings.env || env,
        now: () => now,
        unavailable,
        makeClient: (candidate) => {
          calls.push(candidate.rpcUrl);
          return candidate.rpcUrl === config.rpcUrl
            ? { name: "primary" }
            : backupClient;
        },
        read,
      }),
  };
}

test("a failed read is repeated wholly on a fresh, pinned backup", async () => {
  const h = harness();
  const attempts = [];
  const result = await h.run(async (client) => {
    attempts.push(client.name);
    if (client.name === "primary") throw new Error("offline");
    return "verified";
  });
  assert.equal(result, "verified");
  assert.deepEqual(attempts, ["primary", "backup"]);
  assert.equal(h.calls.length, 2);
});

test("a configured backup shortens the primary timeout without changing the default", async () => {
  for (const [settings, expected] of [
    [env, { timeout: 8000, retryCount: 0 }],
    [{}, undefined],
    [{ ...env, GUARDIAN_VERIFICATION_CHECKPOINT_HASH: "bad" }, undefined],
  ]) {
    const observed = [];
    await withVerificationRpc({
      config,
      env: settings,
      read: async () => "ok",
      makeClient: (_, options) => {
        observed.push(options);
        return {};
      },
    });
    assert.deepEqual(observed, [expected]);
  }
});

test("unavailable results retry, but pending and rejected vaults do not", async () => {
  const h = harness();
  assert.equal(
    (
      await h.run(
        async (client) => ({
          status:
            client.name === "primary" ? "unavailable" : "confirmed-denied",
        }),
        (result) => result.status === "unavailable",
      )
    ).status,
    "confirmed-denied",
  );
  const pending = harness();
  assert.equal(
    (await pending.run(async () => ({ status: "pending" }))).status,
    "pending",
  );
  assert.equal(pending.calls.length, 1);
  const rejected = harness();
  await assert.rejects(
    rejected.run(async () => {
      throw new RejectedVault("invalid");
    }),
    RejectedVault,
  );
  assert.equal(rejected.calls.length, 1);
});

test("a wrong, stale, future or misconfigured backup never supplies data", async () => {
  const bad = [
    harness(backup({ getChainId: async () => 1 })),
    harness(
      backup({
        getBlock: async (args) =>
          args.blockTag
            ? { number: 45n, hash, timestamp: BigInt(now / 1000) }
            : { hash: `0x${"ff".repeat(32)}` },
      }),
    ),
    harness(
      backup({
        getBlock: async (args) =>
          args.blockTag
            ? { number: 45n, hash, timestamp: BigInt(now / 1000) - 301n }
            : { hash },
      }),
    ),
    harness(
      backup({
        getBlock: async (args) =>
          args.blockTag
            ? { number: 45n, hash, timestamp: BigInt(now / 1000) + 31n }
            : { hash },
      }),
    ),
    harness(backup(), {
      env: { ...env, GUARDIAN_VERIFICATION_CHECKPOINT_HASH: "invalid" },
    }),
    harness(backup(), { config: { ...config, profile: "live-me" } }),
  ];
  for (const h of bad) {
    let backupRead = false;
    await assert.rejects(
      h.run(async (client) => {
        if (client.name === "primary") throw new Error("primary unavailable");
        backupRead = true;
        return "incorrect";
      }),
      /primary unavailable/,
    );
    assert.equal(backupRead, false);
  }
});
