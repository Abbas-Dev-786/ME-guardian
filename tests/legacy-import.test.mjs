import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  importLegacyState,
  tableTargets,
} from "../web/server/d1/legacy-import.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

// Legacy schema as the old Node code created it, which differs from the
// migrations (for example payment_relayer_state had no lease columns).
const legacySchema = `
  CREATE TABLE gate_private_state (vault TEXT, name TEXT, value TEXT NOT NULL, PRIMARY KEY (vault,name));
  CREATE TABLE gate_transactions (id TEXT PRIMARY KEY, chain INTEGER NOT NULL, owner TEXT NOT NULL, label TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', hash TEXT, UNIQUE(chain, owner, label));
  CREATE TABLE guardian_owner_settings (owner_address TEXT NOT NULL, setting_key TEXT NOT NULL, setting_value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (owner_address, setting_key));
  CREATE TABLE identity_requests (requested_at INTEGER NOT NULL);
  CREATE TABLE owner_sessions (token_hash TEXT PRIMARY KEY, address TEXT NOT NULL, expires_at INTEGER NOT NULL, challenge_id TEXT NOT NULL, verified_at INTEGER NOT NULL);
  CREATE TABLE payment_relayer_state (relayer_address TEXT PRIMARY KEY, next_nonce TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE payment_jobs (job_id TEXT PRIMARY KEY, owner_address TEXT NOT NULL, chain_id INTEGER NOT NULL, vault_address TEXT NOT NULL, operation_id TEXT NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL, proposal_json TEXT, payment_operation_id TEXT, error_code TEXT, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
`;

function legacy(t, extraSql = "") {
  const db = new DatabaseSync(":memory:", { readBigInts: true });
  t.after(() => db.close());
  db.exec(legacySchema + extraSql);
  db.prepare("INSERT INTO gate_private_state VALUES (?,?,?)").run(
    "0xvault",
    "role:agent",
    '"0xsecret"',
  );
  db.prepare(
    "INSERT INTO gate_transactions (id,chain,owner,label,payload,state,hash) VALUES (?,?,?,?,?,?,?)",
  ).run("t1", 400, "0xowner", "deploy", "{}", "submitted", "0xhash");
  db.prepare("INSERT INTO guardian_owner_settings VALUES (?,?,?,?)").run(
    "0xowner",
    "active_agent_id",
    "2",
    1_797_000_000_000,
  );
  db.prepare("INSERT INTO identity_requests VALUES (?)").run(5);
  db.prepare(
    "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
  ).run("h", "0xowner", 1, "c", 1);
  db.prepare("INSERT INTO payment_relayer_state VALUES (?,?,?)").run(
    "0xrelayer",
    "7",
    9_007_199_254_740_991,
  );
  db.prepare(
    "INSERT INTO payment_jobs (job_id,owner_address,chain_id,vault_address,operation_id,input_hash,status,proposal_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "j1",
    "0xowner",
    400,
    "0xvault",
    "op",
    "ih",
    "proposal-ready",
    null,
    1,
    2,
  );
  return db;
}

async function targets(t) {
  return {
    identity: (await openTestD1(t)).db,
    jobs: (await openTestD1(t, { database: "jobs" })).db,
    operator: (await openTestD1(t, { database: "operator" })).db,
  };
}

test("legacy rows are copied to their new databases and verified", async (t) => {
  const source = legacy(t);
  const dbs = await targets(t);
  const { report, skipped } = await importLegacyState({ source, targets: dbs });
  assert.deepEqual(skipped, ["identity_requests"]);
  const byTable = Object.fromEntries(report.map((r) => [r.table, r]));
  assert.equal(byTable.gate_private_state.database, "operator");
  assert.equal(byTable.payment_jobs.database, "jobs");
  assert.equal(byTable.owner_sessions.database, "identity");
  for (const row of report) assert.equal(row.rows, 1);
  // Private gate state reaches only the operator database.
  assert.equal(
    (
      await dbs.operator
        .prepare("SELECT value FROM gate_private_state WHERE name='role:agent'")
        .first()
    ).value,
    '"0xsecret"',
  );
  // Large but safe integers and NULLs survive exactly.
  const relayer = await dbs.identity
    .prepare(
      "SELECT next_nonce, updated_at, reserved_owner FROM payment_relayer_state",
    )
    .first();
  assert.deepEqual(
    { ...relayer },
    {
      next_nonce: "7",
      updated_at: 9_007_199_254_740_991,
      reserved_owner: null,
    },
  );
  assert.equal(
    (
      await dbs.identity
        .prepare("SELECT COUNT(*) AS n FROM identity_requests")
        .first()
    ).n,
    0,
  );
});

test("the import refuses to merge into a database that already has rows", async (t) => {
  const source = legacy(t);
  const dbs = await targets(t);
  await dbs.identity
    .prepare("INSERT INTO owner_sessions VALUES ('existing','0xother',1,'c',1)")
    .run();
  await assert.rejects(
    importLegacyState({ source, targets: dbs }),
    /owner_sessions is not empty/,
  );
  // Nothing was written before the refusal.
  assert.equal(
    (
      await dbs.operator
        .prepare("SELECT COUNT(*) AS n FROM gate_private_state")
        .first()
    ).n,
    0,
  );
});

test("the import refuses data it cannot carry exactly", async (t) => {
  const unknownTable = legacy(t, "CREATE TABLE mystery (x TEXT);");
  await assert.rejects(
    importLegacyState({ source: unknownTable, targets: await targets(t) }),
    /without a D1 home: mystery/,
  );
  const extraColumn = legacy(
    t,
    "ALTER TABLE owner_sessions ADD COLUMN legacy_only TEXT;",
  );
  await assert.rejects(
    importLegacyState({ source: extraColumn, targets: await targets(t) }),
    /owner_sessions lacks legacy columns: legacy_only/,
  );
  const raw = new DatabaseSync(":memory:", { readBigInts: true });
  t.after(() => raw.close());
  raw.exec(legacySchema);
  raw
    .prepare("INSERT INTO payment_relayer_state VALUES (?,?,?)")
    .run("0xr", "1", 2n ** 60n);
  await assert.rejects(
    importLegacyState({ source: raw, targets: await targets(t) }),
    /updated_at holds an integer D1 cannot keep exactly/,
  );
  const blob = new DatabaseSync(":memory:", { readBigInts: true });
  t.after(() => blob.close());
  blob.exec(legacySchema);
  blob
    .prepare("INSERT INTO gate_private_state VALUES (?,?,?)")
    .run("v", "n", new Uint8Array([1, 2]));
  await assert.rejects(
    importLegacyState({ source: blob, targets: await targets(t) }),
    /value type D1 import does not support/,
  );
});

test("rows that break a NOT NULL rule are refused unless dropping is explicit", async (t) => {
  // The earliest legacy schema allowed sessions without a challenge link.
  const withNull = () => {
    const db = legacy(
      t,
      "DROP TABLE owner_sessions; CREATE TABLE owner_sessions (token_hash TEXT PRIMARY KEY, address TEXT NOT NULL, expires_at INTEGER NOT NULL, challenge_id TEXT, verified_at INTEGER);",
    );
    db.prepare(
      "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,?)",
    ).run("orphan", "0xowner", 1, null, null);
    return db;
  };
  const refused = await targets(t);
  await assert.rejects(
    importLegacyState({ source: withNull(), targets: refused }),
    /owner_sessions has 1 row\(s\) with NULL in a NOT NULL column/,
  );
  assert.equal(
    (
      await refused.operator
        .prepare("SELECT COUNT(*) AS n FROM gate_private_state")
        .first()
    ).n,
    0,
  );
  const dbs = await targets(t);
  const { report } = await importLegacyState({
    source: withNull(),
    targets: dbs,
    dropInvalidRows: true,
  });
  const sessions = report.find((r) => r.table === "owner_sessions");
  assert.equal(sessions.rows, 1);
  assert.equal(sessions.dropped, 1);
  assert.equal(
    (
      await dbs.identity
        .prepare("SELECT COUNT(*) AS n FROM owner_sessions")
        .first()
    ).n,
    1,
  );
});
test("every legacy table has exactly one destination", () => {
  for (const database of Object.values(tableTargets))
    assert.ok(["identity", "jobs", "operator"].includes(database));
});
