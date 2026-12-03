import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createMeSdk } from "../web/server/identity/sdk.mjs";

test("compiled ME SDK converts and recovers an EVM address", async () => {
  const sdk = await createMeSdk("testnet");
  assert.equal(
    sdk.httpClient.getBaseURLByLayer("hub"),
    "https://beta-hub-1317.explorer-testnet.me",
  );
  const address = "0x1111111111111111111111111111111111111111";
  const converted = sdk.wallet.convert0xToMeAddress(address);
  assert.equal(converted, "me1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3jw6tsc");
  assert.equal(
    sdk.wallet.convertMeTo0xAddress(converted).toLowerCase(),
    address,
  );
});

test("address conversion CLI exits successfully and rejects malformed input", () => {
  const valid = spawnSync(
    process.execPath,
    [
      "web/scripts/convert-me-address.mjs",
      "0x1111111111111111111111111111111111111111",
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /me1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3jw6tsc/);

  const invalid = spawnSync(
    process.execPath,
    ["web/scripts/convert-me-address.mjs", "not-an-address"],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(invalid.status, 1);
});
