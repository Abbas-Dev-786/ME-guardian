import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { insertOperation } from "../web/server/payments/cloudflare-owner-route.mjs";
import { persistSignerSignature } from "../web/server/payments/cloudflare-signer.mjs";

test("D1 operation insertion enforces the daily cap and preserves an existing operation", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    await readFile(
      new URL("../web/migrations/0003_payment_operations.sql", import.meta.url),
      "utf8",
    ),
  );
  const db = {
    prepare(sql) {
      return {
        async run(...args) {
          return sqlite.prepare(sql).run(...args);
        },
      };
    },
  };
  const now = Date.now();
  const owner = "0xowner";
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      insertOperation(
        db,
        { operationId: String(i) },
        owner,
        "hash-" + i,
        3,
        now,
      ),
    ),
  );
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM payment_operations").get().n,
    3,
  );
  await insertOperation(db, { operationId: "0" }, owner, "different", 3, now);
  assert.equal(
    sqlite
      .prepare(
        "SELECT payload_hash FROM payment_operations WHERE operation_id='0'",
      )
      .get().payload_hash,
    "hash-0",
  );
  sqlite.close();
});

test("an expired signer lease cannot attach a signature to a later intent", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    await readFile(
      new URL("../web/migrations/0003_payment_operations.sql", import.meta.url),
      "utf8",
    ),
  );
  const owner = "0x1111111111111111111111111111111111111111";
  sqlite
    .prepare(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,processing_token,request_hash,intent_json,prepared_block_hash) VALUES (?,?,?,'signing-requested',0,0,?,?,?,?)",
    )
    .run(
      "op",
      owner,
      "payload",
      "old-lease",
      "old-request",
      "old-intent",
      "old-block",
    );
  const old = sqlite.prepare("SELECT * FROM payment_operations").get();
  sqlite
    .prepare(
      "UPDATE payment_operations SET processing_token=?, request_hash=?, intent_json=?, prepared_block_hash=?",
    )
    .run("new-lease", "new-request", "new-intent", "new-block");
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              return {
                meta: {
                  changes: Number(sqlite.prepare(sql).run(...args).changes),
                },
              };
            },
          };
        },
      };
    },
  };
  const rejected = await persistSignerSignature(
    db,
    old,
    "op",
    owner,
    "old-signature",
  );
  assert.equal(rejected.meta.changes, 0);
  const current = sqlite.prepare("SELECT * FROM payment_operations").get();
  const accepted = await persistSignerSignature(
    db,
    current,
    "op",
    owner,
    "new-signature",
  );
  assert.equal(accepted.meta.changes, 1);
  assert.equal(
    sqlite.prepare("SELECT signature FROM payment_operations").get().signature,
    "new-signature",
  );
  sqlite.close();
});
