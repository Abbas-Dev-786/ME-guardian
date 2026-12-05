import test from "node:test";
import assert from "node:assert/strict";
import { waitForClaimChainTime } from "../web/server/identity/claim-chain-time.mjs";

test("waits for chain time to reach a fresh identity observation", async () => {
  let reads = 0;
  const client = {
    getBlock: async () => ({ timestamp: ++reads === 1 ? 99n : 100n }),
  };
  const block = await waitForClaimChainTime(
    client,
    100n,
    { timestamp: 98n },
    { wait: async () => {} },
  );
  assert.equal(block.timestamp, 100n);
  assert.equal(reads, 2);
});

test("rejects stale observations, excessive clock skew, and a chain that does not advance", async () => {
  const client = { getBlock: async () => ({ timestamp: 99n }) };
  const options = { attempts: 2, wait: async () => {} };
  await assert.rejects(
    waitForClaimChainTime(client, 100n, { timestamp: 39n }, options),
  );
  await assert.rejects(
    waitForClaimChainTime(client, 100n, { timestamp: 401n }, options),
  );
  await assert.rejects(
    waitForClaimChainTime(client, 100n, { timestamp: 99n }, options),
  );
});
