import test from "node:test";
import assert from "node:assert/strict";
import { assertActiveOwnerMandate } from "../web/server/owner-mandate-activation.mjs";

test("mandate activation rejects the wrong chain and expired or revoked mandates", () => {
  const owner = "0x1111111111111111111111111111111111111111";
  const vault = "0x2222222222222222222222222222222222222222";
  const signer = "0x3333333333333333333333333333333333333333";
  const input = {
    actualChainId: 400,
    expectedChainId: 400,
    owner,
    vault,
    signer,
    timestamp: 100n,
    mandate: { owner, vault, signer, revoked: false, expiresAt: 101n },
  };
  assert.doesNotThrow(() => assertActiveOwnerMandate(input));
  assert.throws(() => assertActiveOwnerMandate({ ...input, actualChainId: 1 }));
  assert.throws(() => assertActiveOwnerMandate({ ...input, timestamp: 101n }));
  assert.throws(() =>
    assertActiveOwnerMandate({
      ...input,
      mandate: { ...input.mandate, revoked: true },
    }),
  );
  assert.throws(() =>
    assertActiveOwnerMandate({
      ...input,
      mandate: { ...input.mandate, signer: owner },
    }),
  );
});
