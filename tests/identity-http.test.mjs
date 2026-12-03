import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount } from "viem/accounts";
import { createIdentityHandlers } from "../web/server/identity/http.mjs";
import { readVerifiedSession } from "../web/scripts/lib/verified-session.mjs";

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

test("HTTP challenges enforce origin and issue only one wallet session", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const handlers = createIdentityHandlers(db, { origin, chainId: 400 });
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
      (
        await handlers.challenge(
          request("/challenge", { ...input, chainId: 1 }),
        )
      ).status,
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
    assert.equal(
      readVerifiedSession(db, wallet.address, { origin, chainId: 400 }).address,
      wallet.address,
    );
    db.prepare("UPDATE owner_sessions SET expires_at = 0").run();
    assert.throws(() =>
      readVerifiedSession(db, wallet.address, { origin, chainId: 400 }),
    );
    assert.equal(
      readVerifiedSession(
        db,
        wallet.address,
        { origin, chainId: 400 },
        Date.now(),
        { allowExpiredSession: true },
      ).address,
      wallet.address,
    );
    assert.throws(() =>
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
      db.prepare("SELECT COUNT(*) AS total FROM owner_sessions").get().total,
      1,
    );
  } finally {
    db.close();
  }
});

test("challenge endpoint limits requests and bounds request size", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const handlers = createIdentityHandlers(db, {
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
  } finally {
    db.close();
  }
});

test("association requires a verified session and never returns private identity fields", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const sdk = {
      wallet: { convert0xToMeAddress: () => "me1test" },
      identity: {
        getMeIdByAddress: async () => ({ hasMeId: false, info: null }),
        getMeIdBySubAccount: async () => ({
          hasMeId: true,
          info: {
            address: "me1main",
            subAccount: "me1test",
            did: "private-did",
          },
        }),
      },
    };
    const handlers = createIdentityHandlers(db, {
      origin,
      chainId: 400,
      network: "testnet",
      layer: "hub",
      sdkProvider: async () => sdk,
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
    assert.equal(
      db.prepare("SELECT COUNT(*) AS total FROM identity_observations").get()
        .total,
      1,
    );
  } finally {
    db.close();
  }
});
