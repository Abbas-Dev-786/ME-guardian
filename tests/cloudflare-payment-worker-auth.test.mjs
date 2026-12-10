import test from "node:test";
import assert from "node:assert/strict";
import signer from "../web/cloudflare/payment-signer-worker.mjs";
import relayer from "../web/cloudflare/payment-relayer-worker.mjs";

const token = "a".repeat(48);
const env = {
  GUARDIAN_SIGNER_SERVICE_TOKEN: token,
  GUARDIAN_RELAYER_SERVICE_TOKEN: "c".repeat(48),
  GUARDIAN_AGENT_PRIVATE_KEY: `0x${"01".repeat(32)}`,
};
const request = (path, authorization) =>
  new Request(`https://private.internal${path}`, {
    method: "POST",
    headers: authorization ? { authorization } : {},
    body: "{}",
  });

test("private signer and relayer reject absent, wrong and unconfigured credentials before handling requests", async () => {
  for (const [worker, path] of [
    [signer, "/address"],
    [signer, "/sign"],
    [relayer, "/relay"],
  ]) {
    assert.equal((await worker.fetch(request(path), env)).status, 401);
    assert.equal(
      (await worker.fetch(request(path, `Bearer ${"b".repeat(48)}`), env))
        .status,
      401,
    );
    assert.equal(
      (await worker.fetch(request(path, `Bearer ${token}`), {})).status,
      401,
    );
  }
  assert.equal(
    (await signer.fetch(request("/address", `Bearer ${token}`), env)).status,
    200,
  );
  assert.equal(
    (await relayer.fetch(request("/relay", `Bearer ${token}`), env)).status,
    401,
  );
});
