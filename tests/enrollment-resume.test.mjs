import assert from "node:assert/strict";
import test from "node:test";
import { enrollmentAttempt } from "../web/scripts/lib/enrollment-attempt.mjs";

test("expired unsubmitted issuance starts a new attempt without reusing queued labels", () => {
  const saved = { claim: { epoch: "1", expiresAt: "100", nonce: "42" } };
  assert.deepEqual(enrollmentAttempt(saved, 1n, 100n, null, "smoke "), {
    refresh: true,
    prefix: "smoke ",
  });
  assert.deepEqual(enrollmentAttempt(saved, 1n, 99n, null, "smoke "), {
    refresh: false,
    prefix: "smoke attempt 42 ",
  });
  assert.deepEqual(
    enrollmentAttempt(saved, 1n, 100n, { hash: "0x123" }, "smoke "),
    { refresh: false, prefix: "smoke attempt 42 " },
  );
  assert.deepEqual(enrollmentAttempt(saved, 2n, 99n, null, "smoke "), {
    refresh: true,
    prefix: "smoke ",
  });
});
