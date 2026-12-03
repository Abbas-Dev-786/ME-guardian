import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { createCloudflareChallengeStore } from "../web/server/identity/cloudflare-challenge-store.mjs";
import { createCloudflareChallenges } from "../web/server/identity/cloudflare-challenges.mjs";

test("a challenge is consumed once and cannot be consumed at expiry", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    readFileSync(
      new URL("../web/migrations/0001_identity.sql", import.meta.url),
      "utf8",
    ),
  );
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              const r = sqlite.prepare(sql).run(...args);
              return { meta: { changes: Number(r.changes) } };
            },
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null;
            },
          };
        },
      };
    },
  };
  const store = createCloudflareChallengeStore(db);
  await store.insert({
    id: "one",
    address: "address",
    message: "message",
    expiresAt: 100,
  });
  assert.equal((await store.find("one")).message, "message");
  const results = await Promise.all([
    store.consume("one", 99),
    store.consume("one", 99),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
  await store.insert({
    id: "two",
    address: "address",
    message: "message",
    expiresAt: 100,
  });
  assert.equal(await store.consume("two", 100), false);
  sqlite.close();
});

test("Cloudflare challenges require the owner signature and reject concurrent replay", async () => {
  const owner = privateKeyToAccount(`0x${"01".repeat(32)}`);
  const other = privateKeyToAccount(`0x${"02".repeat(32)}`);
  const entries = new Map();
  const store = {
    async insert(item) {
      entries.set(item.id, {
        ...item,
        expires_at: item.expiresAt,
        consumed_at: null,
      });
    },
    async find(id) {
      return entries.get(id);
    },
    async consume(id, now) {
      const item = entries.get(id);
      if (item.consumed_at !== null || item.expires_at <= now) return false;
      item.consumed_at = now;
      return true;
    },
  };
  const service = createCloudflareChallenges(store, {
    origin: "https://guardian.example",
    chainId: 400,
  });
  const challenge = await service.issueOwnerChallenge({
    address: owner.address,
    chainId: 400,
  });
  await assert.rejects(
    service.verifyOwnerChallenge({
      challengeId: challenge.challengeId,
      signature: await other.signMessage({ message: challenge.message }),
    }),
  );
  const signature = await owner.signMessage({ message: challenge.message });
  const results = await Promise.allSettled([
    service.verifyOwnerChallenge({
      challengeId: challenge.challengeId,
      signature,
    }),
    service.verifyOwnerChallenge({
      challengeId: challenge.challengeId,
      signature,
    }),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
});
