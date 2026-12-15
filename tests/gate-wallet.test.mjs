import assert from "node:assert/strict";
import test from "node:test";
import { walletQueue } from "../web/scripts/lib/wallet-queue.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

test("a transaction can be reserved once and reconciled after a lost response", async (t) => {
  const { db } = await openTestD1(t, { only: ["0012_gate_transactions.sql"] });
  const owner = "0x1111111111111111111111111111111111111111";
  const other = "0x2222222222222222222222222222222222222222";
  const queue = walletQueue(db, 400, owner);
  const row = await queue.prepare("deploy identity", {
    from: owner,
    data: "0x12",
    value: "0x0",
    nonce: "0x0",
  });
  assert.equal(await walletQueue(db, 400, other).pending(), null);
  assert.equal(await queue.reserve(row.id), true);
  assert.equal(await queue.reserve(row.id), false);
  assert.equal(
    (await queue.prepare(row.label, row.transaction)).state,
    "reserved",
  );
  const hash = "0x" + "ab".repeat(32);
  await queue.submitted(row.id, hash);
  assert.equal((await queue.get(row.label)).hash, hash);
  await assert.rejects(queue.submitted(row.id, "0x" + "cd".repeat(32)));
  assert.equal(await queue.pending(), null);
});

test("concurrent reservations of one transaction have exactly one winner", async (t) => {
  const { db } = await openTestD1(t, { only: ["0012_gate_transactions.sql"] });
  const owner = "0x1111111111111111111111111111111111111111";
  const queue = walletQueue(db, 400, owner);
  const row = await queue.prepare("deploy vault", {
    from: owner,
    data: "0x34",
    value: "0x0",
    nonce: "0x1",
  });
  const results = await Promise.all(
    Array.from({ length: 6 }, () => queue.reserve(row.id)),
  );
  assert.equal(results.filter(Boolean).length, 1);
});
