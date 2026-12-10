import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  reserveRelayerNonce,
  persistRaw,
} from "../web/server/payments/cloudflare-relayer-store.mjs";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    readFileSync(
      new URL("../web/migrations/0003_payment_operations.sql", import.meta.url),
      "utf8",
    ),
  );
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              return sqlite.prepare(sql).get(...args) || null;
            },
            async run() {
              return {
                meta: { changes: sqlite.prepare(sql).run(...args).changes },
              };
            },
          };
        },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  for (const operationId of ["one", "two"])
    sqlite
      .prepare(
        "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at) VALUES (?,'owner','hash','relaying',0,0)",
      )
      .run(operationId);
  return { db, sqlite };
}

test("expired holders are fenced and the original nonce remains reserved for recovery", async () => {
  const { db, sqlite } = database();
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
  const saved = sqlite
    .prepare("SELECT * FROM payment_operations WHERE operation_id='one'")
    .get();
  assert.equal(saved.signed_raw_tx, tx.raw);
  assert.equal(saved.tx_hash, tx.hash);
  assert.equal(saved.status, "submission-unknown");
  assert.equal(
    sqlite
      .prepare("SELECT COUNT(*) AS n FROM payment_operation_transactions")
      .get().n,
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
    sqlite
      .prepare(
        "UPDATE payment_operations SET status=? WHERE operation_id='one'",
      )
      .run(status);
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
  sqlite
    .prepare(
      "UPDATE payment_operations SET status='confirmed-denied' WHERE operation_id='one'",
    )
    .run();
  const next = await reserveRelayerNonce(db, {
    ...input,
    operationId: "two",
    pendingNonce: 5,
    now: 1203,
  });
  assert.equal(next.nonce, "5");
  sqlite.close();
});

test("a changed operation cannot be overwritten or release its reservation", async () => {
  const { db, sqlite } = database();
  const reservation = await reserveRelayerNonce(db, {
    address: "relayer",
    owner: "owner",
    operationId: "one",
    pendingNonce: 0,
  });
  sqlite
    .prepare(
      "UPDATE payment_operations SET status='confirmed-denied' WHERE operation_id='one'",
    )
    .run();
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
    sqlite
      .prepare(
        "SELECT tx_hash FROM payment_operations WHERE operation_id='one'",
      )
      .get().tx_hash,
    null,
  );
  assert.equal(
    sqlite.prepare("SELECT reserved_operation FROM payment_relayer_state").get()
      .reserved_operation,
    "one",
  );
  sqlite.close();
});
