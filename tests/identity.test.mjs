import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { privateKeyToAccount } from "viem/accounts";
import { createChallenges } from "../web/server/identity/challenges.mjs";

const owner = privateKeyToAccount(`0x${"01".repeat(32)}`);
const other = privateKeyToAccount(`0x${"02".repeat(32)}`);

test("challenge requires the intended signer and is consumed exactly once", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const service = createChallenges(db, {
      origin: "http://localhost:3000",
      chainId: 400,
    });
    const request = service.issueOwnerChallenge({
      address: owner.address,
      chainId: 400,
    });
    const wrong = await other.signMessage({ message: request.message });
    await assert.rejects(
      service.verifyOwnerChallenge({
        challengeId: request.challengeId,
        signature: wrong,
      }),
    );
    const signature = await owner.signMessage({ message: request.message });
    const outcomes = await Promise.allSettled([
      service.verifyOwnerChallenge({
        challengeId: request.challengeId,
        signature,
      }),
      service.verifyOwnerChallenge({
        challengeId: request.challengeId,
        signature,
      }),
    ]);
    assert.equal(
      outcomes.filter((result) => result.status === "fulfilled").length,
      1,
    );
    assert.equal(
      outcomes.filter((result) => result.status === "rejected").length,
      1,
    );
    assert.throws(() =>
      service.issueOwnerChallenge({ address: owner.address, chainId: 1 }),
    );
  } finally {
    db.close();
  }
});

test("expiry is exclusive", async () => {
  const db = new DatabaseSync(":memory:");
  let time = 1_700_000_000_000;
  try {
    const service = createChallenges(db, {
      origin: "http://localhost:3000",
      chainId: 400,
      now: () => time,
    });
    const request = service.issueOwnerChallenge({
      address: owner.address,
      chainId: 400,
    });
    const signature = await owner.signMessage({ message: request.message });
    time = request.expiresAt;
    await assert.rejects(
      service.verifyOwnerChallenge({
        challengeId: request.challengeId,
        signature,
      }),
      /expired/,
    );
  } finally {
    db.close();
  }
});

test("a signature from a different domain or altered message fails", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const service = createChallenges(db, {
      origin: "https://guardian.example",
      chainId: 400,
    });
    const request = service.issueOwnerChallenge({
      address: owner.address,
      chainId: 400,
    });
    for (const message of [
      request.message.replaceAll("guardian.example", "other.example"),
      request.message.replace("Chain ID: 400", "Chain ID: 401"),
    ]) {
      const signature = await owner.signMessage({ message });
      await assert.rejects(
        service.verifyOwnerChallenge({
          challengeId: request.challengeId,
          signature,
        }),
      );
    }
    const signature = await owner.signMessage({ message: request.message });
    assert.equal(
      (
        await service.verifyOwnerChallenge({
          challengeId: request.challengeId,
          signature,
        })
      ).address,
      owner.address,
    );
  } finally {
    db.close();
  }
});
