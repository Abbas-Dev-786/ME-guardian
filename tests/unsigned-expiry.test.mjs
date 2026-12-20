import assert from "node:assert/strict";
import test from "node:test";
import {
  expireIfUnsigned,
  expireSignedUnbroadcast,
} from "../web/server/payments/unsigned-expiry.mjs";

const vault = "0x0000000000000000000000000000000000000001";
const row = (over = {}) => ({
  operation_id: "op",
  owner_address: "0xowner",
  status: "signing-requested",
  signature: null,
  intent_json: JSON.stringify({ agentId: "1", nonce: "7", deadline: "1000" }),
  ...over,
});

// An in-memory row and the two statements expireIfUnsigned runs.
function fakeDb(stored) {
  return {
    updates: 0,
    prepare(sql) {
      return {
        get: async () => {
          if (sql.startsWith("UPDATE")) {
            if (stored.status !== "signing-requested" || stored.signature)
              return null;
            this.updates += 1;
            stored.status = "expired-unsigned";
            return { ...stored };
          }
          return { ...stored };
        },
      };
    },
  };
}
const chain = ({ now, used = false }) => ({
  getBlock: async () => ({ timestamp: BigInt(now) }),
  readContract: async ({ functionName, args }) => {
    assert.equal(functionName, "usedNonces");
    assert.deepEqual(args, [1n, 7n]);
    return used;
  },
});

test("an unsigned payment expires at its deadline, by chain time", async () => {
  const stored = row();
  const db = fakeDb(stored);
  const before = await expireIfUnsigned({
    db,
    row: row(),
    client: chain({ now: 999 }),
    vault,
  });
  assert.equal(before.status, "signing-requested", "not before the deadline");
  const at = await expireIfUnsigned({
    db,
    row: row(),
    client: chain({ now: 1000 }),
    vault,
  });
  assert.equal(at.status, "expired-unsigned", "the vault refuses at deadline");
  assert.equal(db.updates, 1);
});

test("a used nonce or an attached signature is never marked expired", async () => {
  const stored = row();
  const db = fakeDb(stored);
  const used = await expireIfUnsigned({
    db,
    row: row(),
    client: chain({ now: 2000, used: true }),
    vault,
  });
  assert.equal(used.status, "signing-requested", "the vault saw the intent");
  const signed = row({ signature: "0xsig", status: "relaying" });
  assert.equal(
    await expireIfUnsigned({
      db,
      row: signed,
      client: chain({ now: 2000 }),
      vault,
    }),
    signed,
  );
  assert.equal(db.updates, 0);
});

test("a signature that wins the race keeps the operation", async () => {
  const stored = row({ status: "relaying", signature: "0xsig" });
  const result = await expireIfUnsigned({
    db: fakeDb(stored),
    row: row(),
    client: chain({ now: 2000 }),
    vault,
  });
  assert.equal(result.status, "relaying");
});

test("signed requests expire only without a reserved transaction, nonce, or on-chain use", async () => {
  const signed = row({
    status: "signed",
    signature: "0xsig",
    signed_raw_tx: null,
    relayer_nonce: null,
  });
  const db = {
    prepare(sql) {
      return {
        get: async () =>
          sql.startsWith("UPDATE")
            ? { ...signed, status: "expired-signed" }
            : signed,
      };
    },
  };
  const expire = (candidate, now, used = false) =>
    expireSignedUnbroadcast({
      db,
      row: candidate,
      client: chain({ now, used }),
      vault,
    });
  assert.equal((await expire(signed, 999)).status, "signed");
  assert.equal((await expire(signed, 1000)).status, "expired-signed");
  assert.equal((await expire(signed, 1000, true)).status, "signed");
  assert.equal(
    (await expire({ ...signed, signed_raw_tx: "0x01" }, 1000)).status,
    "signed",
  );
  assert.equal(
    (await expire({ ...signed, relayer_nonce: 0 }, 1000)).status,
    "signed",
  );
  assert.equal(
    (await expire({ ...signed, status: "relaying" }, 1000)).status,
    "relaying",
  );
});
