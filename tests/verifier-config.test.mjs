import assert from "node:assert/strict";
import test from "node:test";
import { deploymentFromEnvironment } from "../web/server/verification/deployment.mjs";

test("public deployment configuration requires matching chain and valid addresses", () => {
  const address = "0x1111111111111111111111111111111111111111";
  const manifest = {
    chainId: 400,
    identityRegistry: address,
    passportRegistry: address,
    vault: address,
  };
  assert.deepEqual(
    deploymentFromEnvironment(JSON.stringify(manifest), 400),
    manifest,
  );
  assert.throws(() => deploymentFromEnvironment(JSON.stringify(manifest), 1));
  assert.throws(() =>
    deploymentFromEnvironment(
      JSON.stringify({ ...manifest, vault: "bad" }),
      400,
    ),
  );
  assert.throws(() => deploymentFromEnvironment("not-json", 400));
});
