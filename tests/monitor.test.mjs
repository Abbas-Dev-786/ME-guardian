import assert from "node:assert/strict";
import test from "node:test";
import {
  collectProblems,
  deliverAlerts,
  runMonitor,
  updateAlerts,
} from "../web/server/monitor.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const now = Date.UTC(2026, 11, 16, 12);
const MIN = 60_000;
const relayer = "0x6fe03ad3bc367c44b67514e137054798b1161a91";

async function seed(db) {
  const run = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .run();
  await run(
    "UPDATE platform_control SET payments_paused = 1, reason = 'drill', updated_at = ?",
    now,
  );
  await run(
    "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at,signed_raw_tx) VALUES ('stuck','o','h','submitted',0,?,'0x01'),('fresh','o','h','submitted',0,?,'0x02'),('done','o','h','confirmed-executed',0,0,'0x03'),('held','o','h','held',0,0,'0x04')",
    now - 30 * MIN,
    now - MIN,
  );
  for (let i = 0; i < 5; i++)
    await run(
      "INSERT INTO payment_operations (operation_id,owner_address,payload_hash,status,created_at,updated_at) VALUES (?,'o','h','failed',0,?)",
      `f${i}`,
      now - MIN,
    );
  await run(
    "INSERT INTO payment_relayer_state (relayer_address,next_nonce,updated_at) VALUES (?,'0',0)",
    relayer,
  );
}

test("the monitor reports each health signal without private data", async (t) => {
  const { db } = await openTestD1(t);
  await seed(db);
  const client = {
    getBalance: async () => 5n,
    getBlock: async () => ({ timestamp: BigInt(now / 1000) }),
  };
  const problems = await collectProblems({
    env: { GUARDIAN_IDENTITY_DB: db, EXPECTED_EVM_CHAIN_ID: "400" },
    client,
    now,
  });
  const ids = problems.map((p) => p.id).sort();
  assert.deepEqual(ids, [
    "failed-operations",
    "payments-paused",
    "relayer-balance:" + relayer,
    "relayer-lane-blocked",
  ]);
  const lane = problems.find((p) => p.id === "relayer-lane-blocked");
  assert.match(lane.message, /1 relayed payment\(s\).*stuck \(submitted\)/);
  assert.equal(
    problems.find((p) => p.id === "payments-paused").message,
    "Payments are paused: drill.",
  );
});

test("alerts are sent once, repeated after six hours, and resolved when cleared", async (t) => {
  const { db } = await openTestD1(t);
  const problem = {
    id: "relayer-lane-blocked",
    severity: "critical",
    message: "lane",
  };
  const first = await updateAlerts({ db, problems: [problem], now });
  assert.deepEqual(
    first.map((a) => a.state),
    ["new"],
  );
  assert.deepEqual(
    await updateAlerts({ db, problems: [problem], now: now + 5 * MIN }),
    [],
    "no repeat within six hours",
  );
  const reminder = await updateAlerts({
    db,
    problems: [problem],
    now: now + 6 * 60 * MIN,
  });
  assert.deepEqual(
    reminder.map((a) => a.state),
    ["ongoing"],
  );
  const resolved = await updateAlerts({
    db,
    problems: [],
    now: now + 7 * 60 * MIN,
  });
  assert.deepEqual(
    resolved.map((a) => [a.state, a.message]),
    [["resolved", "Resolved: lane"]],
  );
  assert.deepEqual(
    await updateAlerts({ db, problems: [], now: now + 8 * 60 * MIN }),
    [],
    "resolved once",
  );
  const again = await updateAlerts({
    db,
    problems: [problem],
    now: now + 9 * 60 * MIN,
  });
  assert.deepEqual(
    again.map((a) => a.state),
    ["new"],
    "a recurrence is a new alert",
  );
});

test("alerts are posted to the webhook in Slack and Discord form", async () => {
  const posted = [];
  const fetcher = async (url, init) => {
    posted.push({ url, body: JSON.parse(init.body) });
    return new Response(null, { status: 204 });
  };
  const result = await deliverAlerts(
    {
      GUARDIAN_ALERT_WEBHOOK_URL: "https://hooks.example/abc",
      GUARDIAN_ALERT_LABEL: "Guardian staging",
    },
    [{ id: "x", severity: "critical", message: "Relayer low" }],
    { fetcher },
  );
  assert.deepEqual(result, { logged: 1, posted: 1 });
  assert.equal(posted[0].body.text, "[Guardian staging] CRITICAL Relayer low");
  assert.equal(posted[0].body.content, posted[0].body.text);
  assert.deepEqual(
    await deliverAlerts({}, [{ id: "x", severity: "warning", message: "m" }]),
    { logged: 1, posted: 0 },
    "logs only without a webhook",
  );
  await assert.rejects(
    deliverAlerts({ GUARDIAN_ALERT_WEBHOOK_URL: "http://plain.example" }, [
      { id: "x", severity: "warning", message: "m" },
    ]),
    /https/,
  );
});

test("a failing health check is itself an alert", async (t) => {
  const { db } = await openTestD1(t);
  const broken = {
    prepare(sql) {
      if (sql.includes("alert_state")) return db.prepare(sql);
      throw new Error("D1 unavailable");
    },
  };
  const result = await runMonitor({ GUARDIAN_IDENTITY_DB: broken }, { now });
  assert.deepEqual(
    result.alerts.map((a) => a.id),
    ["monitor-failed"],
  );
});

test("the monitor warns about an expiring selected mandate and extra active mandates", async (t) => {
  const { db } = await openTestD1(t);
  const vault = "0x3333333333333333333333333333333333333333";
  const passport = "0x4444444444444444444444444444444444444444";
  await db
    .prepare(
      "INSERT INTO vault_agents (chain_id,vault_address,agent_id,signer_address,enrolled_block,selected) VALUES (400,?,'3','0xs',1,1),(400,?,'4','0xs',1,0)",
    )
    .bind(vault, vault)
    .run();
  const chainNow = BigInt(now / 1000);
  const client = {
    getBalance: async () => 10n ** 18n,
    getBlock: async () => ({ timestamp: chainNow }),
    readContract: async ({ args }) => ({
      revoked: false,
      // Agent 3 expires in 20 hours; agent 4 in 10 days.
      expiresAt: args[0] === 3n ? chainNow + 20n * 3600n : chainNow + 864000n,
    }),
  };
  const problems = await collectProblems({
    env: {
      GUARDIAN_IDENTITY_DB: db,
      EXPECTED_EVM_CHAIN_ID: "400",
      GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
        chainId: 400,
        vault,
        identityRegistry: passport,
        passportRegistry: passport,
      }),
    },
    client,
    now,
  });
  assert.deepEqual(problems.map((p) => p.id).sort(), [
    `mandate-expiring:${vault}:3`,
    `multiple-mandates:${vault}`,
  ]);
  assert.match(
    problems.find((p) => p.id.startsWith("mandate")).message,
    /expires in 20 hours/,
  );
});

test("successive runs check every agent in batches of whole vaults and wrap", async (t) => {
  const { db } = await openTestD1(t);
  const passport = "0x4444444444444444444444444444444444444444";
  const vaults = Array.from(
    { length: 150 },
    (_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`,
  );
  // 150 vaults with three agents each: 450 agents, more than two batches.
  const rows = vaults.flatMap((vault, v) =>
    [0, 1, 2].map(
      (k) => `(400,'${vault}','${v * 3 + k + 1}','0xs',1,${k === 0 ? 1 : 0})`,
    ),
  );
  for (let i = 0; i < rows.length; i += 50)
    await db
      .prepare(
        `INSERT INTO vault_agents (chain_id,vault_address,agent_id,signer_address,enrolled_block,selected) VALUES ${rows.slice(i, i + 50).join(",")}`,
      )
      .run();
  const chainNow = BigInt(now / 1000);
  const revoked = new Set();
  let checked = [];
  const client = {
    getBalance: async () => 10n ** 18n,
    getBlock: async () => ({ timestamp: chainNow }),
    readContract: async ({ args }) => {
      checked.push(Number(args[0]));
      // Every mandate is active, so every vault has three active mandates.
      return { revoked: revoked.has(args[0]), expiresAt: chainNow + 864000n };
    },
  };
  const env = {
    GUARDIAN_IDENTITY_DB: db,
    EXPECTED_EVM_CHAIN_ID: "400",
    GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
      chainId: 400,
      vault: vaults[0],
      identityRegistry: passport,
      passportRegistry: passport,
    }),
  };
  const run = async (at) => {
    checked = [];
    const coverage = {};
    const problems = await collectProblems({ env, client, now: at, coverage });
    const alerts = await updateAlerts({
      db,
      problems,
      now: at,
      keep: coverage.keep,
    });
    return { agents: checked, problems, alerts };
  };
  const vaultsIn = (problems) =>
    problems.map((p) => p.id.replace("multiple-mandates:", ""));

  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await run(now + i * 5 * MIN));
  // 201 rows are read; the vault of the 201st row is left for the next run.
  assert.deepEqual(
    runs.map((r) => r.agents.length),
    [198, 198, 54],
  );
  const all = runs.flatMap((r) => r.agents).sort((a, b) => a - b);
  assert.deepEqual(
    all,
    Array.from({ length: 450 }, (_, i) => i + 1),
    "every agent is checked exactly once per cycle",
  );
  // Whole vaults per batch, so each vault's active count is complete.
  assert.deepEqual(vaultsIn(runs[0].problems), vaults.slice(0, 66));
  assert.deepEqual(vaultsIn(runs[1].problems), vaults.slice(66, 132));
  assert.deepEqual(vaultsIn(runs[2].problems), vaults.slice(132));
  assert.ok(
    runs.every((r) => r.alerts.every((a) => a.state === "new")),
    "alerts for vaults outside a batch are not resolved",
  );
  const { results: active } = await db
    .prepare("SELECT count(*) AS n FROM alert_state WHERE active = 1")
    .all();
  assert.equal(active[0].n, 150);

  // The fourth run wraps to the first vault and sends nothing new.
  const wrapped = await run(now + 15 * MIN);
  assert.deepEqual(wrapped.agents, runs[0].agents);
  assert.deepEqual(wrapped.alerts, []);

  // A vault whose extra mandates were revoked is resolved when its batch
  // comes round again, and only then.
  revoked.add(2n);
  revoked.add(3n);
  assert.deepEqual((await run(now + 20 * MIN)).alerts, []);
  assert.deepEqual((await run(now + 25 * MIN)).alerts, []);
  const resolved = await run(now + 30 * MIN);
  assert.deepEqual(
    resolved.alerts.map((a) => [a.id, a.state]),
    [[`multiple-mandates:${vaults[0]}`, "resolved"]],
  );
});

test("a vault with more agents than one batch does not stall the cursor", async (t) => {
  const { db } = await openTestD1(t);
  const big = "0x1111111111111111111111111111111111111111";
  const small = "0x2222222222222222222222222222222222222222";
  const rows = Array.from(
    { length: 250 },
    (_, i) => `(400,'${big}','${i + 1}','0xs',1,0)`,
  );
  rows.push(`(400,'${small}','1000','0xs',1,1)`);
  for (let i = 0; i < rows.length; i += 50)
    await db
      .prepare(
        `INSERT INTO vault_agents (chain_id,vault_address,agent_id,signer_address,enrolled_block,selected) VALUES ${rows.slice(i, i + 50).join(",")}`,
      )
      .run();
  let checked = [];
  const chainNow = BigInt(now / 1000);
  const client = {
    getBalance: async () => 10n ** 18n,
    getBlock: async () => ({ timestamp: chainNow }),
    readContract: async ({ args }) => {
      checked.push(Number(args[0]));
      return { revoked: true, expiresAt: chainNow + 864000n };
    },
  };
  const env = {
    GUARDIAN_IDENTITY_DB: db,
    EXPECTED_EVM_CHAIN_ID: "400",
    GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
      chainId: 400,
      vault: big,
      identityRegistry: big,
      passportRegistry: big,
    }),
  };
  const batches = [];
  for (let i = 0; i < 3; i++) {
    checked = [];
    await collectProblems({ env, client, now });
    batches.push(checked);
  }
  assert.equal(batches[0].length, 200, "the batch size is kept");
  assert.deepEqual(batches[1], [1000], "the next run moves past the vault");
  assert.deepEqual(batches[2], batches[0], "and then wraps");
});

test("without the cursor table the monitor warns and still checks agents", async (t) => {
  const { db } = await openTestD1(t);
  await db.prepare("DROP TABLE monitor_cursors").run();
  const client = {
    getBalance: async () => 10n ** 18n,
    getBlock: async () => ({ timestamp: BigInt(now / 1000) }),
  };
  const problems = await collectProblems({
    env: { GUARDIAN_IDENTITY_DB: db, EXPECTED_EVM_CHAIN_ID: "400" },
    client,
    now,
  });
  assert.deepEqual(
    problems.map((p) => p.id),
    ["monitor-cursor-missing"],
  );
});
