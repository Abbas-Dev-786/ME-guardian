import assert from "node:assert/strict";
import test from "node:test";
import { lookupThroughIdentityService } from "../web/server/identity/cloudflare-lookup.mjs";
import identityWorker from "../web/cloudflare/identity-worker.mjs";

const token = "a".repeat(48);

test("private identity service results are validated and failures are rejected", async () => {
  const input = {
    address: "0x1111111111111111111111111111111111111111",
    network: "testnet",
    layer: "hub",
  };
  const service = {
    async fetch(request) {
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
      assert.deepEqual(await request.json(), input);
      return Response.json({
        status: "associated",
        evidenceDigest: "digest",
        privateEvidence: { secret: "private" },
      });
    },
  };
  assert.equal(
    (await lookupThroughIdentityService(service, input, token)).status,
    "associated",
  );
  await assert.rejects(
    lookupThroughIdentityService(
      { fetch: async () => new Response(null, { status: 503 }) },
      input,
      token,
    ),
  );
  await assert.rejects(
    lookupThroughIdentityService(
      { fetch: async () => Response.json({ status: "fabricated" }) },
      input,
      token,
    ),
  );
});

test("identity service rejects requests without its own configured credential", async () => {
  const request = (authorization) =>
    new Request("https://identity.internal/lookup", {
      method: "POST",
      headers: authorization ? { authorization } : {},
      body: "{}",
    });
  const env = { GUARDIAN_IDENTITY_SERVICE_TOKEN: token };
  assert.equal((await identityWorker.fetch(request(), env)).status, 401);
  assert.equal(
    (await identityWorker.fetch(request(`Bearer ${"b".repeat(48)}`), env))
      .status,
    401,
  );
  assert.equal(
    (await identityWorker.fetch(request(`Bearer ${token}`), {})).status,
    401,
  );
  assert.equal(
    (await identityWorker.fetch(request(`Bearer ${token}`), env)).status,
    503,
  );
  await assert.rejects(
    lookupThroughIdentityService(
      {
        fetch: () => {
          throw new Error("must not call");
        },
      },
      {},
      "",
    ),
  );
});
