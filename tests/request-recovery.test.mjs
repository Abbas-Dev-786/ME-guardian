import assert from "node:assert/strict";
import test from "node:test";
import { recoverByRequestHash } from "../web/server/payments/reconcile-submission.mjs";

test("request recovery scans past the RPC window and prefers a held request to its later finalization", async () => {
  const heldHash = `0x${"aa".repeat(32)}`;
  const finalizedHash = `0x${"bb".repeat(32)}`;
  const row = {
    operation_id: "op",
    owner_address: "owner",
    request_hash: `0x${"11".repeat(32)}`,
    prepared_block: 1,
    tx_hash: null,
  };
  const calls = [];
  const client = {
    getBlockNumber: async () => 15000n,
    getLogs: async ({ event, fromBlock, toBlock }) => {
      calls.push([event.name, fromBlock, toBlock]);
      if (fromBlock === 10001n && event.name === "PaymentHeld")
        return [{ transactionHash: heldHash }];
      if (fromBlock === 10001n && event.name === "PaymentExecuted")
        return [{ transactionHash: finalizedHash }];
      return [];
    },
  };
  const db = {
    prepare(sql) {
      return {
        run: async (...args) => {
          if (sql.includes("SET tx_hash")) {
            row.tx_hash = args[0];
            row.status = "submitted";
          }
        },
        get: async () => row,
      };
    },
  };
  const recovered = await recoverByRequestHash({
    db,
    row,
    client,
    deployment: { vault: `0x${"22".repeat(20)}` },
  });
  assert.equal(recovered.tx_hash, heldHash);
  assert.ok(calls.some(([, from]) => from === 10001n));
  assert.ok(calls.every(([, from, to]) => to - from <= 9999n));
});

test("request recovery saves progress across bounded status reads", async () => {
  const row = {
    operation_id: "op",
    owner_address: "owner",
    request_hash: `0x${"11".repeat(32)}`,
    prepared_block: 1,
    tx_hash: null,
    request_scan_cursor: null,
  };
  const hash = `0x${"cc".repeat(32)}`;
  const client = {
    getBlockNumber: async () => 50000n,
    getLogs: async ({ event, fromBlock, toBlock }) =>
      event.name === "PaymentDenied" && fromBlock <= 45000n && toBlock >= 45000n
        ? [{ transactionHash: hash }]
        : [],
  };
  const db = {
    prepare(sql) {
      return {
        run: async (...args) => {
          if (sql.includes("SET request_scan_cursor"))
            row.request_scan_cursor = args[0];
          if (sql.includes("SET tx_hash")) row.tx_hash = args[0];
        },
        get: async () => row,
      };
    },
  };
  const args = {
    db,
    row,
    client,
    deployment: { vault: `0x${"22".repeat(20)}` },
  };
  await recoverByRequestHash(args);
  assert.equal(row.tx_hash, null);
  assert.ok(row.request_scan_cursor > 30000);
  await recoverByRequestHash(args);
  assert.equal(row.tx_hash, hash);
});
