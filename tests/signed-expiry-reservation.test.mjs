import assert from "node:assert/strict";
import test from "node:test";
import { reserveRelayerNonce } from "../web/server/payments/cloudflare-relayer-store.mjs";
import { expireSignedUnbroadcast } from "../web/server/payments/unsigned-expiry.mjs";
import { d1OwnerDatabase } from "../web/server/owner-state.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

// The real D1 schema, the relayer's real reservation code and the real expiry
// SQL. The chain says the intent deadline has passed and its nonce is unused.
const vault = "0x0000000000000000000000000000000000000001";
const owner = "0x00000000000000000000000000000000000000aa";
const relayer = "0x00000000000000000000000000000000000000bb";
const intent = JSON.stringify({ agentId: "1", nonce: "7", deadline: "1000" });
const chain = {
  getBlock: async () => ({ timestamp: 2000n }),
  readContract: async () => false,
};

async function database(t) {
  const { db } = await openTestD1(t, {
    only: ["0003_payment_operations.sql"],
  });
  const insert = (operationId, status = "signed") =>
    db
      .prepare(
        "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,signature,intent_json) VALUES (?,?,'hash',?,0,0,'0xsig',?)",
      )
      .bind(operationId, owner, status, intent)
      .run();
  const row = (operationId) =>
    db
      .prepare("SELECT * FROM payment_operations WHERE operation_id=?")
      .bind(operationId)
      .first();
  const expire = async (operationId) =>
    expireSignedUnbroadcast({
      db: d1OwnerDatabase(db),
      row: await row(operationId),
      client: chain,
      vault,
    });
  return { db, insert, row, expire };
}

test("a signed operation holding a relayer reservation is not expired, so the lane can be freed", async (t) => {
  const { db, insert, row, expire } = await database(t);
  await insert("held-lane");
  await insert("next-payment");
  // The relay reserved nonce 5 for this operation, then failed before it
  // copied the nonce onto the row: the row is "signed" with no relayer_nonce.
  const reservation = await reserveRelayerNonce(db, {
    address: relayer,
    owner,
    operationId: "held-lane",
    pendingNonce: 5,
    now: 0,
    leaseMs: 1,
  });
  assert.equal(reservation.nonce, "5");
  assert.equal((await row("held-lane")).relayer_nonce, null);

  const kept = await expire("held-lane");
  assert.equal(kept.status, "signed", "the reservation keeps it resumable");
  assert.equal(
    await reserveRelayerNonce(db, {
      address: relayer,
      owner,
      operationId: "next-payment",
      pendingNonce: 6,
      now: 10,
    }),
    null,
    "while it is reserved, no other operation can use the relayer",
  );
  const resumed = await reserveRelayerNonce(db, {
    address: relayer,
    owner,
    operationId: "held-lane",
    pendingNonce: 6,
    now: 10,
  });
  assert.equal(resumed.nonce, "5", "a retry resumes the same nonce");
});

test("a signed operation with no reservation expires; a claim that wins first keeps it", async (t) => {
  const { db, insert, expire } = await database(t);
  await insert("never-reserved");
  const expired = await expire("never-reserved");
  assert.equal(expired.status, "expired-signed");
  assert.match(expired.status_detail, /Nothing was sent/);

  // Another operation's reservation does not stop this one from expiring.
  await insert("other");
  await insert("unrelated");
  await reserveRelayerNonce(db, {
    address: relayer,
    owner,
    operationId: "other",
    pendingNonce: 1,
    now: 0,
  });
  assert.equal((await expire("unrelated")).status, "expired-signed");

  // A relay claim moved the row to "relaying" after it was read: the
  // conditional update loses and the current row is returned.
  await insert("claimed");
  const stale = await db
    .prepare("SELECT * FROM payment_operations WHERE operation_id='claimed'")
    .first();
  await db
    .prepare(
      "UPDATE payment_operations SET status='relaying' WHERE operation_id='claimed'",
    )
    .run();
  const result = await expireSignedUnbroadcast({
    db: d1OwnerDatabase(db),
    row: stale,
    client: chain,
    vault,
  });
  assert.equal(result.status, "relaying");
});
