import assert from "node:assert/strict";
import test from "node:test";
import { feeAtReceipt, relayFunding } from "../web/scripts/lib/me-fees.mjs";
const hash = "0x" + "ab".repeat(32);
const block = {
  block_id: { hash: hash.slice(2) },
  block: {
    header: { height: "42", chain_id: "mechain_400-1" },
    data: { txs: ["sample"] },
  },
};
const event = (type, attrs) => ({
  type,
  attributes: Object.entries(attrs).map(([key, value]) => ({ key, value })),
});
const events = [
  event("ethereum_tx", { ethereumTxHash: hash }),
  event("tx", { fee: "1umec" }),
  event("transfer", {
    sender: "payer",
    recipient: "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2",
    amount: "1umec",
  }),
];
const results = { height: "42", txs_results: [{ code: 0, events }] };
const receipt = { blockHash: hash, blockNumber: 42n, transactionHash: hash };
test("Hub fee uses charged bank units and requires canonical transaction attribution", () => {
  assert.equal(
    feeAtReceipt(block, results, receipt, "payer").fee,
    10000000000n,
  );
  assert.throws(() =>
    feeAtReceipt(block, results, { ...receipt, blockHash: "0x123" }, "payer"),
  );
  assert.throws(() =>
    feeAtReceipt(
      block,
      results,
      { ...receipt, transactionHash: "0x123" },
      "payer",
    ),
  );
  assert.throws(() => feeAtReceipt(block, results, receipt, "different payer"));
  assert.equal(relayFunding(7n, true), 20000000000n);
});
