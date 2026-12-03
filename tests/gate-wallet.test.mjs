import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { walletQueue } from "../web/scripts/lib/wallet-queue.mjs";

test("a transaction can be reserved once and reconciled after a lost response", () => {
  const db = new DatabaseSync(":memory:");
  const owner = "0x1111111111111111111111111111111111111111";
  const other = "0x2222222222222222222222222222222222222222";
  const queue = walletQueue(db, 400, owner);
  const row = queue.prepare("deploy identity", {
    from: owner,
    data: "0x12",
    value: "0x0",
    nonce: "0x0",
  });
  assert.equal(walletQueue(db, 400, other).pending(), null);
  assert.equal(queue.reserve(row.id), true);
  assert.equal(queue.reserve(row.id), false);
  assert.equal(queue.prepare(row.label, row.transaction).state, "reserved");
  const hash = "0x" + "ab".repeat(32);
  queue.submitted(row.id, hash);
  assert.equal(queue.get(row.label).hash, hash);
  assert.throws(() => queue.submitted(row.id, "0x" + "cd".repeat(32)));
  assert.equal(queue.pending(), null);
  db.close();
});
