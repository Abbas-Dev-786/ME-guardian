import assert from "node:assert/strict";
import test from "node:test";
import {
  claimDigest,
  ME_ID_PRESENT,
  paymentIntentDigest,
} from "../web/shared/typed-data.mjs";

test("typed-data digests match the fixed Solidity vectors", () => {
  const target = `0x${"11".repeat(20)}`;
  const owner = `0x${"22".repeat(20)}`;
  const issuerId = `0x${"33".repeat(32)}`;
  const evidenceDigest = `0x${"44".repeat(32)}`;
  const claim = {
    owner,
    claimType: ME_ID_PRESENT,
    issuerId,
    epoch: 1n,
    checkedAt: 1700000000n,
    issuedAt: 1700000000n,
    expiresAt: 1700003600n,
    nonce: 7n,
    evidenceDigest,
  };
  const payment = {
    agentId: 1n,
    agentSigner: owner,
    asset: `0x${"00".repeat(20)}`,
    payeeId: issuerId,
    payeeVersion: 1n,
    proposedRecipient: owner,
    amount: 100n,
    nonce: 7n,
    deadline: 1700003600n,
    policyVersion: 2n,
    purposeHash: evidenceDigest,
  };
  const claimHash = claimDigest(400, target, claim);
  const paymentHash = paymentIntentDigest(400, target, payment);
  assert.equal(
    claimHash,
    "0x76b3f162083d2e57eba83c2a45aee3e516bcf5e25c9a0ba78fa1e87abbe22933",
  );
  assert.equal(
    paymentHash,
    "0x7a9cd9fbdc87cb000d093b6b626f14df6eb76919f72a91df6dec804a927f6377",
  );
  assert.notEqual(claimDigest(1, target, claim), claimHash);
  assert.notEqual(paymentIntentDigest(400, owner, payment), paymentHash);
});
