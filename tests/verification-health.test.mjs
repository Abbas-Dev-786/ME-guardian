import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { verificationProblems } from "../web/server/verification/health.mjs";
import { runMonitor } from "../web/server/monitor.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const hash = `0x${"a".repeat(64)}`;
const vault = `0x${"b".repeat(40)}`;
const env = {
  GUARDIAN_VERIFY_ORIGIN: "https://guardian.example",
  GUARDIAN_VERIFY_HEALTH_TX: hash,
  GUARDIAN_VERIFY_HEALTH_VAULT: vault,
  EXPECTED_EVM_CHAIN_ID: "400",
};
const ok = async (url) =>
  url.includes("/decisions/")
    ? Response.json({
        status: "confirmed-denied",
        reasonCode: 10,
        transaction: { hash },
      })
    : Response.json({ chainId: 400, vault, mandates: [], complete: false });

test("verification checks validate the public receipt and mandate contents", async () => {
  assert.deepEqual(await verificationProblems(env, { fetcher: ok }), []);
  for (const response of [
    Response.json({ status: "unavailable" }),
    Response.json({ status: "confirmed-executed" }),
    new Response("down", { status: 503 }),
    new Response("not json"),
  ]) {
    const problems = await verificationProblems(env, {
      fetcher: (url) => (url.includes("/decisions/") ? response : ok(url)),
    });
    assert.deepEqual(
      problems.map((p) => p.id),
      ["verification-receipt"],
    );
  }
  const problems = await verificationProblems(env, {
    fetcher: (url) =>
      url.includes("/mandates")
        ? Response.json({ chainId: 1, vault, mandates: [], complete: true })
        : ok(url),
  });
  assert.deepEqual(
    problems.map((p) => p.id),
    ["verification-vault"],
  );
  const degraded = await verificationProblems(env, {
    fetcher: (url) =>
      url.includes("/decisions/")
        ? Response.json({
            status: "confirmed-denied",
            reasonCode: 10,
            transaction: { hash },
            readSource: "backup",
          })
        : Response.json({
            chainId: 400,
            vault,
            mandates: [],
            complete: false,
            incompleteReason: "backup-cache",
          }),
  });
  assert.deepEqual(
    degraded.map((p) => p.id),
    ["verification-receipt", "verification-vault"],
  );
  assert.ok(degraded.every((p) => p.message.includes("using backup")));
  assert.deepEqual(await verificationProblems({}, { fetcher: ok }), []);
  assert.equal(
    (
      await verificationProblems({
        ...env,
        GUARDIAN_VERIFY_ORIGIN: "http://bad",
      })
    )[0].id,
    "verification-configuration",
  );
});

test("scheduled monitoring alerts on failure and resolves on recovery", async (t) => {
  const { db } = await openTestD1(t);
  const monitored = { ...env, GUARDIAN_IDENTITY_DB: db };
  const failed = await runMonitor(monitored, {
    now: 100_000,
    fetcher: (url) =>
      url.includes("/mandates")
        ? Promise.reject(new Error("offline"))
        : ok(url),
  });
  assert.deepEqual(
    failed.alerts.map((a) => [a.id, a.state]),
    [["verification-vault", "new"]],
  );
  const recovered = await runMonitor(monitored, {
    now: 400_000,
    fetcher: ok,
  });
  assert.deepEqual(
    recovered.alerts.map((a) => [a.id, a.state]),
    [["verification-vault", "resolved"]],
  );
});

test("an unrelated monitor failure does not resolve unchecked alerts", async (t) => {
  const { db } = await openTestD1(t);
  await db
    .prepare(
      "INSERT INTO alert_state (alert_id,active,severity,detail,first_seen,last_sent) VALUES ('relayer-lane-blocked',1,'critical','lane',0,0)",
    )
    .run();
  const failing = {
    prepare(sql) {
      if (sql.includes("FROM payment_operations")) throw new Error("offline");
      return db.prepare(sql);
    },
  };
  const result = await runMonitor(
    { ...env, GUARDIAN_IDENTITY_DB: failing },
    { now: 100_000, fetcher: ok },
  );
  assert.deepEqual(
    result.alerts.map((a) => [a.id, a.state]),
    [["monitor-failed", "new"]],
  );
  const row = await db
    .prepare("SELECT active FROM alert_state WHERE alert_id=?")
    .bind("relayer-lane-blocked")
    .first();
  assert.equal(row.active, 1);
});

test("the public receipt route signals unavailable with HTTP 503", async () => {
  register("./helpers/alias-hooks.mjs", import.meta.url);
  const { GET } =
    await import("../web/app/api/verify/decisions/[txHash]/route.js");
  const response = await GET(new Request("https://guardian.example/"), {
    params: Promise.resolve({ txHash: hash }),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).status, "unavailable");
  const invalid = await GET(new Request("https://guardian.example/"), {
    params: Promise.resolve({ txHash: "invalid" }),
  });
  assert.equal(invalid.status, 400);
});
