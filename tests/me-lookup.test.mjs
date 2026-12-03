import assert from "node:assert/strict";
import test from "node:test";
import { lookupMeAssociation } from "../web/server/identity/me-lookup.mjs";

const address = "0x1111111111111111111111111111111111111111";
const meAddress = "me1example";

function sdkFor(response, reciprocal = { hasMeId: false, info: null }) {
  return {
    wallet: { convert0xToMeAddress: () => meAddress },
    identity: {
      getMeIdBySubAccount: async () => response,
      getMeIdByAddress: async (query) =>
        query !== meAddress || !response.hasMeId
          ? reciprocal
          : { hasMeId: false },
    },
  };
}

async function lookup(sdk) {
  return lookupMeAssociation({
    sdk,
    address,
    network: "testnet",
    layer: "hub",
  });
}

test("identity requires a complete exact association", async () => {
  assert.equal((await lookup(sdkFor({ hasMeId: false }))).status, "missing");
  assert.equal(
    (await lookup(sdkFor({ hasMeId: true, info: {} }))).status,
    "incomplete",
  );
  const info = { address: "me1main", subAccount: "me1other" };
  assert.equal(
    (await lookup(sdkFor({ hasMeId: true, info }))).status,
    "mismatch",
  );
  info.subAccount = meAddress;
  const result = await lookup(sdkFor({ hasMeId: true, info }));
  assert.equal(result.status, "associated");
  assert.match(result.evidenceDigest, /^[0-9a-f]{64}$/);
});

test("a directly registered primary account must match the proven wallet", async () => {
  const missingSub = { hasMeId: false, info: null };
  const primary = { hasMeId: true, info: { address: meAddress } };
  const direct = sdkFor(missingSub, primary);
  direct.identity.getMeIdBySubAccount = () => {
    throw new Error("Unrelated sub-account endpoint unavailable");
  };
  assert.equal((await lookup(direct)).status, "associated");
  const result = await lookup(sdkFor(missingSub, primary));
  assert.equal(result.status, "associated");
  assert.equal(result.method, "getMeIdByAddress");
  assert.match(result.evidenceDigest, /^[0-9a-f]{64}$/);
  assert.equal(
    (
      await lookup(
        sdkFor(missingSub, { hasMeId: true, info: { address: "me1other" } }),
      )
    ).status,
    "mismatch",
  );
  assert.equal(
    (await lookup(sdkFor(missingSub, { hasMeId: true, info: {} }))).status,
    "incomplete",
  );
  assert.equal(
    (await lookup(sdkFor(missingSub, { hasMeId: false, info: null }))).status,
    "missing",
  );
});

test("identity checks reciprocal association and reports outages", async () => {
  const response = { hasMeId: true, info: { address: "me1main" } };
  assert.equal(
    (await lookup(sdkFor(response, { hasMeId: false, info: null }))).status,
    "incomplete",
  );
  assert.equal(
    (
      await lookup(
        sdkFor(response, { hasMeId: true, info: { address: "me1main" } }),
      )
    ).status,
    "incomplete",
  );
  const reciprocal = {
    hasMeId: true,
    info: { address: "me1main", subAccount: meAddress },
  };
  assert.equal(
    (await lookup(sdkFor(response, reciprocal))).status,
    "associated",
  );
  reciprocal.info.address = "me1different";
  assert.equal((await lookup(sdkFor(response, reciprocal))).status, "mismatch");
  reciprocal.info.address = "me1main";
  reciprocal.info.subAccount = "me1other";
  assert.equal((await lookup(sdkFor(response, reciprocal))).status, "mismatch");
  const sdk = sdkFor(response, reciprocal);
  sdk.identity.getMeIdBySubAccount = async () => {
    throw new Error("offline");
  };
  assert.equal((await lookup(sdk)).status, "unavailable");
});
