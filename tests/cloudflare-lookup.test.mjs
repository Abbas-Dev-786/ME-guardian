import assert from "node:assert/strict";
import test from "node:test";
import { lookupThroughIdentityService } from "../web/server/identity/cloudflare-lookup.mjs";

test("private identity service results are validated and failures are rejected", async () => {
  const input = {
    address: "0x1111111111111111111111111111111111111111",
    network: "testnet",
    layer: "hub",
  };
  const service = {
    async fetch(request) {
      assert.equal(request.method, "POST");
      assert.deepEqual(await request.json(), input);
      return Response.json({
        status: "associated",
        evidenceDigest: "digest",
        privateEvidence: { secret: "private" },
      });
    },
  };
  assert.equal(
    (await lookupThroughIdentityService(service, input)).status,
    "associated",
  );
  await assert.rejects(
    lookupThroughIdentityService(
      { fetch: async () => new Response(null, { status: 503 }) },
      input,
    ),
  );
  await assert.rejects(
    lookupThroughIdentityService(
      { fetch: async () => Response.json({ status: "fabricated" }) },
      input,
    ),
  );
});
