import assert from "node:assert/strict";
import test from "node:test";
import {
  d1OwnerDatabase,
  ownerAgentId,
  saveOwnerAgentId,
} from "../web/server/owner-state.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

async function fixture(t) {
  const { db } = await openTestD1(t);
  return { db, state: { cloudflare: true, db: d1OwnerDatabase(db) } };
}

test("D1 owner sessions use prepared parameters and enforce expiration", async (t) => {
  const { db, state } = await fixture(t);
  await db
    .prepare("INSERT INTO owner_sessions VALUES (?,?,?,?,?)")
    .bind("token", "owner", 1000, "challenge", 1)
    .run();
  const query = state.db.prepare(
    "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?",
  );
  assert.deepEqual(
    { ...(await query.get("token", 999)) },
    { address: "owner" },
  );
  assert.equal(await query.get("token", 1000), null);
  assert.equal(await query.get("' OR 1=1 --", 999), null);
});
test("D1 active agent settings persist and remain scoped to owner", async (t) => {
  const { state } = await fixture(t);
  const a = "0x1111111111111111111111111111111111111111";
  const b = "0x2222222222222222222222222222222222222222";
  assert.equal(await ownerAgentId(state, a, "7"), "7");
  await saveOwnerAgentId(state, a, 42n);
  assert.equal(await ownerAgentId(state, a, null), "42");
  assert.equal(await ownerAgentId(state, b, null), null);
  await saveOwnerAgentId(state, a, 43n);
  assert.equal(await ownerAgentId(state, a, null), "43");
});
