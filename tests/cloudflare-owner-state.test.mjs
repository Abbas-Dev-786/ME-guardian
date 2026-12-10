import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  d1OwnerDatabase,
  ownerAgentId,
  saveOwnerAgentId,
} from "../web/server/owner-state.mjs";

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE guardian_owner_settings (
      owner_address TEXT NOT NULL,
      setting_key TEXT NOT NULL,
      setting_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_address, setting_key)
    );
    CREATE TABLE owner_sessions (token_hash TEXT PRIMARY KEY, address TEXT, expires_at INTEGER);
  `);
  const binding = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null;
            },
            async run() {
              return { meta: sqlite.prepare(sql).run(...args) };
            },
          };
        },
      };
    },
  };
  return { sqlite, state: { cloudflare: true, db: d1OwnerDatabase(binding) } };
}

test("D1 owner sessions use prepared parameters and enforce expiration", async (t) => {
  const { sqlite, state } = fixture(t);
  sqlite
    .prepare("INSERT INTO owner_sessions VALUES (?,?,?)")
    .run("token", "owner", 1000);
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
  const { state } = fixture(t);
  const a = "0x1111111111111111111111111111111111111111";
  const b = "0x2222222222222222222222222222222222222222";
  assert.equal(await ownerAgentId(state, a, "7"), "7");
  await saveOwnerAgentId(state, a, 42n);
  assert.equal(await ownerAgentId(state, a, null), "42");
  assert.equal(await ownerAgentId(state, b, null), null);
  await saveOwnerAgentId(state, a, 43n);
  assert.equal(await ownerAgentId(state, a, null), "43");
});
