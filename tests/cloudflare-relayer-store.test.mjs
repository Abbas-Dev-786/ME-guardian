import test from "node:test";
import assert from "node:assert/strict";
import {
  reserveRelayerNonce,
  persistRaw,
} from "../web/server/payments/cloudflare-relayer-store.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

async function database(t) {
  const { db } = await openTestD1(t, {
    only: ["0003_payment_operations.sql"],
  });
  const run = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .run();
  const get = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .first();
  for (const operationId of ["one", "two"])
    await run(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at) VALUES (?,'owner','hash','relaying',0,0)",
      operationId,
    );
  return { db, run, get };
}

test("expired holders are fenced and the original nonce remains reserved for recovery", async (t) => {
  const { db, run, get } = await database(t);
  const input = {
    address: "relayer",
    owner: "owner",
    operationId: "one",
    pendingNonce: 4,
  };
  const first = await reserveRelayerNonce(db, {
    ...input,
    now: 1000,
    leaseMs: 100,
  });
  assert.equal(first.nonce, "4");
  assert.equal(
    await reserveRelayerNonce(db, { ...input, operationId: "two", now: 1200 }),
    null,
  );
  const resumed = await reserveRelayerNonce(db, {
    ...input,
    pendingNonce: 9,
    now: 1200,
  });
  assert.equal(resumed.nonce, "4");
  const tx = {
    raw: "0xaaaa",
    hash: "0x1111",
    vault: "vault",
    inputDigest: "0xabc",
    blockNumber: 8,
    now: 1201,
  };
  assert.equal(await persistRaw(db, first, tx), false);
  assert.equal(await persistRaw(db, resumed, tx), true);
  const saved = await get(
    "SELECT * FROM payment_operations WHERE operation_id='one'",
  );
  assert.equal(saved.signed_raw_tx, tx.raw);
  assert.equal(saved.tx_hash, tx.hash);
  assert.equal(saved.status, "submission-unknown");
  assert.equal(
    (await get("SELECT COUNT(*) AS n FROM payment_operation_transactions")).n,
    1,
  );
  const blocked = await reserveRelayerNonce(db, {
    ...input,
    operationId: "two",
    pendingNonce: 4,
    now: 1202,
  });
  assert.equal(blocked, null);
  for (const status of ["relaying", "submitted", "dropped"]) {
    await run(
      "UPDATE payment_operations SET status=? WHERE operation_id='one'",
      status,
    );
    assert.equal(
      await reserveRelayerNonce(db, {
        ...input,
        operationId: "two",
        pendingNonce: 5,
        now: 1202,
      }),
      null,
    );
  }
  await run(
    "UPDATE payment_operations SET status='confirmed-denied' WHERE operation_id='one'",
  );
  const next = await reserveRelayerNonce(db, {
    ...input,
    operationId: "two",
    pendingNonce: 5,
    now: 1203,
  });
  assert.equal(next.nonce, "5");
});

test("a changed operation cannot be overwritten or release its reservation", async (t) => {
  const { db, run, get } = await database(t);
  const reservation = await reserveRelayerNonce(db, {
    address: "relayer",
    owner: "owner",
    operationId: "one",
    pendingNonce: 0,
  });
  await run(
    "UPDATE payment_operations SET status='confirmed-denied' WHERE operation_id='one'",
  );
  assert.equal(
    await persistRaw(db, reservation, {
      raw: "0xaaaa",
      hash: "0x1111",
      vault: "vault",
      inputDigest: "0xabc",
      blockNumber: 8,
    }),
    false,
  );
  assert.equal(
    (
      await get(
        "SELECT tx_hash FROM payment_operations WHERE operation_id='one'",
      )
    ).tx_hash,
    null,
  );
  assert.equal(
    (await get("SELECT reserved_operation FROM payment_relayer_state"))
      .reserved_operation,
    "one",
  );
});

test("concurrent reservations for one relayer produce exactly one holder", async (t) => {
  const { db } = await database(t);
  const results = await Promise.all(
    ["one", "two"].map((operationId) =>
      reserveRelayerNonce(db, {
        address: "relayer",
        owner: "owner",
        operationId,
        pendingNonce: 7,
        now: 1000,
        leaseMs: 60000,
      }),
    ),
  );
  assert.equal(results.filter(Boolean).length, 1);
});
