import assert from "node:assert/strict";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { createCloudflareIdentityHandlers } from "../web/server/identity/cloudflare-http.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

test("Cloudflare owner session enforces origin, signature, replay and private evidence", async (t) => {
  const { db } = await openTestD1(t, {
    only: ["0001_identity.sql", "0016_tenant_limits.sql"],
  });
  const owner = privateKeyToAccount(`0x${"03".repeat(32)}`);
  const origin = "https://guardian.example";
  const handlers = createCloudflareIdentityHandlers(db, {
    origin,
    chainId: 400,
    network: "testnet",
    layer: "hub",
    associationLookup: async () => ({
      status: "associated",
      checkedAt: "2026-12-03T00:00:00Z",
      evidenceDigest: "digest",
      privateEvidence: { secret: "private" },
    }),
  });
  const req = (body, cookie = "", requestOrigin = origin) =>
    new Request(origin, {
      method: "POST",
      headers: {
        origin: requestOrigin,
        cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await handlers.association(req({}))).status, 400);
  assert.equal(
    (
      await handlers.challenge(
        req(
          { address: owner.address, chainId: 400 },
          "",
          "https://wrong.example",
        ),
      )
    ).status,
    400,
  );
  const challenge = await (
    await handlers.challenge(req({ address: owner.address, chainId: 400 }))
  ).json();
  const signature = await owner.signMessage({ message: challenge.message });
  const session = await handlers.session(
    req({ challengeId: challenge.challengeId, signature }),
  );
  assert.equal(session.status, 200);
  assert.match(
    session.headers.get("set-cookie"),
    /HttpOnly; SameSite=Strict; Max-Age=1800; Secure/,
  );
  assert.equal(
    (
      await handlers.session(
        req({ challengeId: challenge.challengeId, signature }),
      )
    ).status,
    400,
  );
  const cookie = session.headers.get("set-cookie").split(";")[0];
  const result = await handlers.association(req({}, cookie));
  assert.equal(result.status, 200);
  assert.equal((await result.text()).includes("private"), false);
});
