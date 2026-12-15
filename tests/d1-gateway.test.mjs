import assert from "node:assert/strict";
import test from "node:test";
import { createGatewayD1 } from "../web/server/d1/gateway-client.mjs";
import {
  executeGatewayBody,
  startD1Gateway,
} from "../web/server/d1/gateway.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const identityToken = "i".repeat(40);
const jobsToken = "j".repeat(40);

async function gateway(t) {
  const identity = await openTestD1(t, { only: ["0001_identity.sql"] });
  const jobs = await openTestD1(t, { database: "jobs" });
  const server = startD1Gateway({
    databases: {
      identity: { db: identity.db, token: identityToken },
      jobs: { db: jobs.db, token: jobsToken },
    },
  });
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    identity: createGatewayD1({
      url,
      token: identityToken,
      database: "identity",
    }),
    jobs: createGatewayD1({ url, token: jobsToken, database: "jobs" }),
    backing: identity.db,
  };
}

test("the gateway client implements the D1 statement API", async (t) => {
  const { identity } = await gateway(t);
  assert.equal(
    (
      await identity
        .prepare(
          "INSERT INTO owner_challenges (id,address,message,expires_at) VALUES (?,?,?,?)",
        )
        .bind("a", "addr", "msg", 100)
        .run()
    ).meta.changes,
    1,
  );
  const row = await identity
    .prepare("SELECT * FROM owner_challenges WHERE id=?")
    .bind("a")
    .first();
  assert.equal(row.message, "msg");
  assert.equal(row.consumed_at, null);
  assert.equal(
    await identity
      .prepare("SELECT message FROM owner_challenges WHERE id=?")
      .bind("a")
      .first("message"),
    "msg",
  );
  assert.equal(
    await identity
      .prepare("SELECT * FROM owner_challenges WHERE id=?")
      .bind("missing")
      .first(),
    null,
  );
  const all = await identity.prepare("SELECT id FROM owner_challenges").all();
  assert.deepEqual(all.results, [{ id: "a" }]);
});

test("bound parameters are never interpreted as SQL", async (t) => {
  const { identity, backing } = await gateway(t);
  await identity
    .prepare(
      "INSERT INTO owner_challenges (id,address,message,expires_at) VALUES (?,?,?,?)",
    )
    .bind("x'); DROP TABLE owner_challenges; --", "a", "m", 1)
    .run();
  assert.equal(
    (
      await backing
        .prepare("SELECT COUNT(*) AS n FROM owner_challenges")
        .first()
    ).n,
    1,
  );
});

test("a batch is atomic and a failing statement rolls back earlier ones", async (t) => {
  const { identity } = await gateway(t);
  const insert = (id) =>
    identity
      .prepare(
        "INSERT INTO owner_challenges (id,address,message,expires_at) VALUES (?,?,?,?)",
      )
      .bind(id, "a", "m", 1);
  const results = await identity.batch([insert("one"), insert("two")]);
  assert.deepEqual(
    results.map((r) => r.meta.changes),
    [1, 1],
  );
  await assert.rejects(identity.batch([insert("three"), insert("one")]));
  assert.equal(
    (
      await identity
        .prepare("SELECT COUNT(*) AS n FROM owner_challenges")
        .first()
    ).n,
    2,
  );
});

test("concurrent guarded updates through the gateway have one winner", async (t) => {
  const { identity } = await gateway(t);
  await identity
    .prepare(
      "INSERT INTO owner_challenges (id,address,message,expires_at) VALUES ('c','a','m',100)",
    )
    .run();
  const consume = () =>
    identity
      .prepare(
        "UPDATE owner_challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at>?",
      )
      .bind(50, "c", 50)
      .run();
  const results = await Promise.all(Array.from({ length: 8 }, consume));
  assert.equal(results.filter((r) => r.meta.changes === 1).length, 1);
});

test("each database token reaches only its own database", async (t) => {
  const { url, identity, jobs } = await gateway(t);
  await jobs.prepare("SELECT COUNT(*) AS n FROM payment_jobs").first();
  await assert.rejects(
    identity.prepare("SELECT COUNT(*) AS n FROM payment_jobs").first(),
  );
  const crossed = createGatewayD1({
    url,
    token: jobsToken,
    database: "identity",
  });
  await assert.rejects(
    crossed.prepare("SELECT 1").first(),
    (error) => error.statusCode === 401,
  );
  const wrong = createGatewayD1({
    url,
    token: "w".repeat(40),
    database: "jobs",
  });
  await assert.rejects(
    wrong.prepare("SELECT 1").first(),
    (error) => error.statusCode === 401,
  );
  const unknown = createGatewayD1({
    url,
    token: jobsToken,
    database: "other",
  });
  await assert.rejects(
    unknown.prepare("SELECT 1").first(),
    (error) => error.statusCode === 404,
  );
});

test("unsupported parameters are refused by the client and the gateway", async (t) => {
  const { url, identity } = await gateway(t);
  for (const value of [{ nested: true }, Number.NaN, undefined, 1n, true])
    assert.throws(
      () => identity.prepare("SELECT ?").bind(value),
      /Unsupported D1 parameter/,
    );
  await assert.rejects(identity.batch([]), (error) => error.statusCode === 400);
  const raw = (body) =>
    fetch(`${url}/identity/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${identityToken}`,
        "content-type": "application/json",
      },
      body,
    });
  for (const body of [
    "not json",
    JSON.stringify({ batch: false, statements: [] }),
    JSON.stringify({
      batch: false,
      statements: [{ sql: "SELECT ?", params: [{ nested: true }] }],
    }),
    JSON.stringify({
      batch: false,
      statements: [
        { sql: "SELECT 1", params: [] },
        { sql: "SELECT 2", params: [] },
      ],
    }),
  ])
    assert.equal((await raw(body)).status, 400);
  await assert.rejects(
    executeGatewayBody(null, { batch: false, statements: [] }),
    /Invalid statements/,
  );
});
test("gateway and client configuration fail closed", () => {
  assert.throws(
    () =>
      createGatewayD1({
        url: "https://example.com",
        token: identityToken,
        database: "identity",
      }),
    /loopback/,
  );
  assert.throws(
    () =>
      createGatewayD1({
        url: "http://127.0.0.1:1",
        token: "",
        database: "identity",
      }),
    /not configured/,
  );
  assert.throws(
    () =>
      startD1Gateway({
        databases: { identity: { db: {}, token: "short" } },
      }),
    /at least 32/,
  );
  assert.throws(
    () =>
      startD1Gateway({
        databases: {
          identity: { db: {}, token: identityToken },
          jobs: { db: {}, token: identityToken },
        },
      }),
    /distinct tokens/,
  );
});
