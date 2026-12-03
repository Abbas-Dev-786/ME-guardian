import assert from "node:assert/strict";
import test from "node:test";
import { assetBalance } from "../web/scripts/lib/asset.mjs";

test("asset balance selects native and token reads at the requested block", async () => {
  const calls = [];
  const client = {
    getBalance: async (input) => {
      calls.push(input);
      return 5n;
    },
    readContract: async (input) => {
      calls.push(input);
      return 9n;
    },
  };
  const account = "0x1111111111111111111111111111111111111111";
  const native = "0x0000000000000000000000000000000000000000";
  const token = "0x2222222222222222222222222222222222222222";
  assert.equal(await assetBalance(client, native, account, 44n), 5n);
  assert.equal(await assetBalance(client, token, account, 44n), 9n);
  assert.equal(calls[0].blockNumber, 44n);
  assert.equal(calls[1].functionName, "balanceOf");
  assert.deepEqual(calls[1].args, [account]);
  assert.equal(calls[1].blockNumber, 44n);
  await assert.rejects(assetBalance(client, token, account, -1n));
});
