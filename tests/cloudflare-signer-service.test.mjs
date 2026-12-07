import test from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import signer from "../web/cloudflare/payment-signer-worker.mjs";

test("private signer exposes its address to both enrollment and payments", async () => {
  const key = `0x${"00".repeat(31)}01`;
  const token = "a".repeat(32);
  for (const method of ["GET", "POST"]) {
    const response = await signer.fetch(
      new Request("https://signer/address", {
        method,
        headers: { authorization: `Bearer ${token}` },
      }),
      { GUARDIAN_AGENT_PRIVATE_KEY: key, GUARDIAN_SIGNER_SERVICE_TOKEN: token },
    );
    assert.equal(response.status, 200);
    assert.equal(
      (await response.json()).address,
      privateKeyToAccount(key).address,
    );
  }
});
