import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { checkChain, loadConfig } from "../web/scripts/lib/config.mjs";

const env = {
  GUARDIAN_PROFILE: "local",
  EXPECTED_EVM_CHAIN_ID: "31337",
  CONFIRMATIONS: "1",
  EVM_RPC_URL: "http://127.0.0.1:8545",
  GUARDIAN_ORIGIN: "http://127.0.0.1:3000",
  ME_ID_NETWORK: "testnet",
  ME_ID_LAYER: "hub",
};

test("config rejects absent chain and origin paths", () => {
  assert.throws(() => loadConfig({ ...env, EXPECTED_EVM_CHAIN_ID: "" }));
  assert.throws(() =>
    loadConfig({ ...env, GUARDIAN_ORIGIN: "https://example.com/path" }),
  );
});

test("unknown gate check is rejected before connecting to the network", () => {
  const result = spawnSync(
    process.execPath,
    ["web/scripts/gate1.mjs", "ID-99"],
    {
      encoding: "utf8",
      env: {},
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Provide one Gate 1 check ID/);
});

test("chain check rejects mismatched or malformed RPC responses", async () => {
  const config = loadConfig(env);
  const response = (result) => async () => ({
    ok: true,
    json: async () => ({ result }),
  });
  await checkChain(config, response("0x7a69"));
  await assert.rejects(checkChain(config, response("0x190")), /does not match/);
  await assert.rejects(
    checkChain(config, response("31337")),
    /invalid chain ID/,
  );
});
