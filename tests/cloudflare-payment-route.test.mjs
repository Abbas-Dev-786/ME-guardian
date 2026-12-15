import test from "node:test";
import assert from "node:assert/strict";
import { d1OwnerDatabase } from "../web/server/owner-state.mjs";
import { insertOperation } from "../web/server/payments/cloudflare-owner-route.mjs";
import { persistSignerSignature } from "../web/server/payments/cloudflare-signer.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

test("D1 operation insertion enforces the daily cap and preserves an existing operation", async (t) => {
  const { db: binding } = await openTestD1(t, {
    only: ["0003_payment_operations.sql"],
  });
  const db = d1OwnerDatabase(binding);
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
    (
      await binding
        .prepare("SELECT count(*) AS n FROM payment_operations")
        .first()
    ).n,
    3,
  );
  await insertOperation(db, { operationId: "0" }, owner, "different", 3, now);
  assert.equal(
    (
      await binding
        .prepare(
          "SELECT payload_hash FROM payment_operations WHERE operation_id='0'",
        )
        .first()
    ).payload_hash,
    "hash-0",
  );
});

test("an expired signer lease cannot attach a signature to a later intent", async (t) => {
  const { db } = await openTestD1(t, {
    only: ["0003_payment_operations.sql"],
  });
  const owner = "0x1111111111111111111111111111111111111111";
  await db
    .prepare(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,processing_token,request_hash,intent_json,prepared_block_hash) VALUES (?,?,?,'signing-requested',0,0,?,?,?,?)",
    )
    .bind(
      "op",
      owner,
      "payload",
      "old-lease",
      "old-request",
      "old-intent",
      "old-block",
    )
    .run();
  const old = await db.prepare("SELECT * FROM payment_operations").first();
  await db
    .prepare(
      "UPDATE payment_operations SET processing_token=?, request_hash=?, intent_json=?, prepared_block_hash=?",
    )
    .bind("new-lease", "new-request", "new-intent", "new-block")
    .run();
  const rejected = await persistSignerSignature(
    db,
    old,
    "op",
    owner,
    "old-signature",
  );
  assert.equal(rejected.meta.changes, 0);
  const current = await db.prepare("SELECT * FROM payment_operations").first();
  const accepted = await persistSignerSignature(
    db,
    current,
    "op",
    owner,
    "new-signature",
  );
  assert.equal(accepted.meta.changes, 1);
  assert.equal(
    (await db.prepare("SELECT signature FROM payment_operations").first())
      .signature,
    "new-signature",
  );
});
