import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { startD1Gateway } from "../web/server/d1/gateway.mjs";
import {
  createLocalRuntimeEnv,
  loopbackService,
} from "../web/server/local-runtime.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

function capture(t, reply = { ok: true }) {
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    response.writeHead(201, { "content-type": "application/json" });
    response.end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) =>
    server.once("listening", () =>
      resolve({ seen, url: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

test("a loopback service keeps the method, path, token and body but not the host", async (t) => {
  const { seen, url } = await capture(t);
  const service = loopbackService(url);
  const response = await service.fetch(
    new Request("https://signer.internal/sign?x=1", {
      method: "POST",
      headers: { authorization: "Bearer abc" },
      body: JSON.stringify({ operationId: "op" }),
    }),
  );
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(seen, [
    {
      method: "POST",
      url: "/sign?x=1",
      authorization: "Bearer abc",
      body: '{"operationId":"op"}',
    },
  ]);
});

test("a loopback service refuses non-loopback and non-HTTP targets", () => {
  for (const target of [
    "https://127.0.0.1:4311",
    "http://example.com",
    "http://localhost:4311",
  ])
    assert.throws(() => loopbackService(target), /loopback HTTP/);
});

test("local runtime bindings reach the gateway and the host processes", async (t) => {
  const identity = await openTestD1(t, { only: ["0001_identity.sql"] });
  const identityToken = "i".repeat(40);
  const gateway = startD1Gateway({
    databases: { identity: { db: identity.db, token: identityToken } },
  });
  await new Promise((resolve) => gateway.once("listening", resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  const signer = await capture(t);
  const env = createLocalRuntimeEnv({
    GUARDIAN_D1_URL: `http://127.0.0.1:${gateway.address().port}`,
    GUARDIAN_D1_IDENTITY_TOKEN: identityToken,
    GUARDIAN_SIGNER_URL: signer.url,
    GUARDIAN_SIGNER_AUTH_TOKEN: "s".repeat(40),
    GUARDIAN_RELAYER_AUTH_TOKEN: "r".repeat(40),
    GUARDIAN_JOBS_AUTH_TOKEN: "j".repeat(40),
    GUARDIAN_JOBS_SERVICE_TOKEN: "k".repeat(40),
    GUARDIAN_EXPECTED_OWNER: "0xowner",
  });
  assert.equal(env.GUARDIAN_EXPECTED_OWNER, "0xowner");
  await env.GUARDIAN_IDENTITY_DB.prepare(
    "INSERT INTO owner_challenges (id,address,message,expires_at) VALUES (?,?,?,?)",
  )
    .bind("a", "addr", "msg", 1)
    .run();
  assert.equal(
    (
      await identity.db
        .prepare("SELECT message FROM owner_challenges WHERE id='a'")
        .first()
    ).message,
    "msg",
  );
  // Worker-style token names are filled from the existing local names, and an
  // explicit value is never overwritten.
  assert.equal(env.GUARDIAN_SIGNER_SERVICE_TOKEN, "s".repeat(40));
  assert.equal(env.GUARDIAN_RELAYER_SERVICE_TOKEN, "r".repeat(40));
  assert.equal(env.GUARDIAN_JOBS_SERVICE_TOKEN, "k".repeat(40));
  await env.GUARDIAN_SIGNER.fetch(
    new Request("https://signer.internal/sign", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GUARDIAN_SIGNER_SERVICE_TOKEN}`,
      },
      body: "{}",
    }),
  );
  assert.equal(signer.seen[0].url, "/sign");
  assert.equal(signer.seen[0].authorization, `Bearer ${"s".repeat(40)}`);
});

test("the local identity service rejects callers without its token", async () => {
  const env = createLocalRuntimeEnv(
    {
      GUARDIAN_D1_IDENTITY_TOKEN: "i".repeat(40),
    },
    { identityLookup: async (input) => ({ status: "missing", input }) },
  );
  const wrong = await env.GUARDIAN_ME_IDENTITY.fetch(
    new Request("https://identity.internal/lookup", {
      method: "POST",
      headers: { authorization: "Bearer nope" },
      body: "{}",
    }),
  );
  assert.equal(wrong.status, 401);
  const right = await env.GUARDIAN_ME_IDENTITY.fetch(
    new Request("https://identity.internal/lookup", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.GUARDIAN_IDENTITY_SERVICE_TOKEN}`,
      },
      body: JSON.stringify({ address: "0x1" }),
    }),
  );
  assert.deepEqual(await right.json(), {
    status: "missing",
    input: { address: "0x1" },
  });
  assert.match(env.GUARDIAN_IDENTITY_SERVICE_TOKEN, /^[A-Za-z0-9_-]{32,256}$/);
});

test("the local app environment never carries the issuer key", () => {
  const env = createLocalRuntimeEnv({
    GUARDIAN_D1_IDENTITY_TOKEN: "x".repeat(40),
    GUARDIAN_ISSUER_PRIVATE_KEY: `0x${"04".repeat(32)}`,
  });
  assert.equal(env.GUARDIAN_ISSUER_PRIVATE_KEY, undefined);
});
