import assert from "node:assert/strict";
import test from "node:test";
import { probeChain, runtimeMatches } from "../web/scripts/lib/chain.mjs";

test("chain probe checks chain ID, advancing blocks and the exact owner balance", async () => {
  const hash = `0x${"ab".repeat(32)}`;
  let latestCalls = 0;
  const fetchImpl = async (_url, request) => {
    const input = JSON.parse(request.body);
    let result;
    if (input.method === "eth_chainId") result = "0x190";
    if (input.method === "eth_getBlockByNumber") {
      const number =
        input.params[0] === "0x0"
          ? "0x0"
          : ++latestCalls === 1
            ? "0x10"
            : "0x11";
      result = { number, hash };
    }
    if (input.method === "eth_getBalance") result = "0xde0b6b3a7640000";
    return { ok: true, json: async () => ({ result }) };
  };
  const config = {
    rpcUrl: "https://user:pass@example.com/rpc?key=secret",
    chainId: 400,
  };
  const result = await probeChain(
    config,
    "0x1111111111111111111111111111111111111111",
    {
      fetchImpl,
      wait: async () => {},
      attempts: 1,
    },
  );
  assert.equal(result.first.number, "16");
  assert.equal(result.latest.number, "17");
  assert.equal(result.ownerNativeBalanceBaseUnits, "1000000000000000000");
  assert.equal(result.endpoint, "https://example.com/rpc");
  await assert.rejects(
    probeChain({ ...config, chainId: 1 }, result.owner, { fetchImpl }),
    /mismatch/,
  );
});

test("runtime comparison ignores only declared immutable bytes", () => {
  const artifact = {
    deployedBytecode: {
      object: "0x111100002222",
      immutableReferences: { one: [{ start: 2, length: 2 }] },
    },
  };
  assert.equal(runtimeMatches(artifact, "0x1111abcd2222"), true);
  assert.equal(runtimeMatches(artifact, "0x1111abcd2223"), false);
  assert.equal(runtimeMatches(artifact, "0x1111abcd"), false);
  artifact.deployedBytecode.immutableReferences.one[0].start = 50;
  assert.throws(() => runtimeMatches(artifact, "0x1111abcd2222"), /references/);
});
