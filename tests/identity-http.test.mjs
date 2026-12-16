import assert from "node:assert/strict";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { createCloudflareIdentityHandlers } from "../web/server/identity/cloudflare-http.mjs";
import { readVerifiedSession } from "../web/scripts/lib/verified-session.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const wallet = privateKeyToAccount(`0x${"03".repeat(32)}`);
const origin = "https://guardian.example";

function request(path, value, requestOrigin = origin, cookie = "") {
  return new Request(origin + path, {
    method: "POST",
    headers: {
      Origin: requestOrigin,
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify(value),
  });
}

async function identityDb(t) {
  return (
    await openTestD1(t, {
      only: ["0001_identity.sql", "0016_tenant_limits.sql"],
    })
  ).db;
}

test("HTTP challenges enforce origin and issue only one wallet session", async (t) => {
  const db = await identityDb(t);
  const handlers = createCloudflareIdentityHandlers(db, {
    origin,
    chainId: 400,
  });
  const input = { address: wallet.address, chainId: 400 };
  assert.equal(
    (
      await handlers.challenge(
        request("/challenge", input, "https://attacker.example"),
      )
    ).status,
    400,
  );
  assert.equal(
    (await handlers.challenge(request("/challenge", { ...input, chainId: 1 })))
      .status,
    400,
  );
  const response = await handlers.challenge(request("/challenge", input));
  assert.equal(response.status, 200);
  const challenge = await response.json();
  const signature = await wallet.signMessage({ message: challenge.message });
  const submission = { challengeId: challenge.challengeId, signature };
  const result = await handlers.session(request("/session", submission));
  assert.equal(result.status, 200);
  assert.match(
    result.headers.get("set-cookie"),
    /HttpOnly; SameSite=Strict; Max-Age=1800; Secure/,
  );
  assert.equal((await result.json()).address, wallet.address);
  const config = { origin, chainId: 400 };
  assert.equal(
    (await readVerifiedSession(db, wallet.address, config)).address,
    wallet.address,
  );
  await db.prepare("UPDATE owner_sessions SET expires_at = 0").run();
  await assert.rejects(readVerifiedSession(db, wallet.address, config));
  assert.equal(
    (
      await readVerifiedSession(db, wallet.address, config, Date.now(), {
        allowExpiredSession: true,
      })
    ).address,
    wallet.address,
  );
  await assert.rejects(
    readVerifiedSession(db, wallet.address, {
      origin: "https://other.example",
      chainId: 400,
    }),
  );
  assert.equal(
    (await handlers.session(request("/session", submission))).status,
    400,
  );
  assert.equal(
    (await db.prepare("SELECT COUNT(*) AS total FROM owner_sessions").first())
      .total,
    1,
  );
});

test("challenge endpoint limits requests and bounds request size", async (t) => {
  const db = await identityDb(t);
  const handlers = createCloudflareIdentityHandlers(db, {
    origin,
    chainId: 400,
    now: () => 1000,
  });
  assert.equal(
    (
      await handlers.challenge(
        request("/challenge", { value: "x".repeat(5000) }),
      )
    ).status,
    400,
  );
  for (let index = 0; index < 29; index++) {
    await handlers.challenge(
      request("/challenge", { address: wallet.address, chainId: 400 }),
    );
  }
  assert.equal(
    (
      await handlers.challenge(
        request("/challenge", { address: wallet.address, chainId: 400 }),
      )
    ).status,
    400,
  );
});

test("association requires a verified session and never returns private identity fields", async (t) => {
  const db = await identityDb(t);
  const handlers = createCloudflareIdentityHandlers(db, {
    origin,
    chainId: 400,
    network: "testnet",
    layer: "hub",
    associationLookup: async ({ address }) => ({
      status: "associated",
      address,
      checkedAt: "2026-12-03T00:00:00Z",
      evidenceDigest: "digest",
      privateEvidence: { did: "private-did" },
    }),
  });
  assert.equal(
    (await handlers.association(request("/association", {}))).status,
    400,
  );
  const response = await handlers.challenge(
    request("/challenge", { address: wallet.address, chainId: 400 }),
  );
  const challenge = await response.json();
  const signature = await wallet.signMessage({ message: challenge.message });
  const sessionResponse = await handlers.session(
    request("/session", { challengeId: challenge.challengeId, signature }),
  );
  const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
  const association = await handlers.association(
    request("/association", {}, origin, cookie),
  );
  const resultText = await association.text();
  assert.equal(association.status, 200);
  assert.equal(JSON.parse(resultText).status, "associated");
  assert.equal(resultText.includes("private-did"), false);
  const stored = await db
    .prepare("SELECT private_evidence FROM identity_observations")
    .all();
  assert.equal(stored.results.length, 1);
  assert.match(stored.results[0].private_evidence, /private-did/);
});
