import assert from "node:assert/strict";
import test from "node:test";
import { ME_ID_PRESENT } from "../web/shared/typed-data.mjs";
import { readMandate } from "../web/server/verification/mandate.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const passport = "0x3333333333333333333333333333333333333333";
const identity = "0x4444444444444444444444444444444444444444";
const hash = `0x${"11".repeat(32)}`;
const issuerId = `0x${"22".repeat(32)}`;
const evidenceDigest = `0x${"33".repeat(32)}`;
const deployment = {
  chainId: 400,
  vault,
  passportRegistry: passport,
  identityRegistry: identity,
};

function fixture() {
  const mandate = {
    owner,
    vault,
    signer: owner,
    expiresAt: 2000n,
    revoked: false,
    issuerId,
    epoch: 1n,
    claimHash: hash,
  };
  const claim = {
    owner,
    claimType: ME_ID_PRESENT,
    issuerId,
    epoch: 1n,
    checkedAt: 1000n,
    issuedAt: 1000n,
    expiresAt: 1500n,
    evidenceDigest,
  };
  const data = {
    getMandate: mandate,
    owner,
    passportRegistry: passport,
    identityRegistry: identity,
    frozen: false,
    getClaim: claim,
    hashClaim: hash,
    issuers: [owner, 2n],
    isEpochQuarantined: false,
    revokedClaims: false,
  };
  const block = { number: 100n, hash, timestamp: 1600n };
  const client = {
    getChainId: async () => 400,
    getBlock: async () => block,
    readContract: async ({ functionName }) => data[functionName],
  };
  const observation = {
    status: "associated",
    address: owner,
    evidenceDigest,
    checkedAt: new Date(1000 * 1000).toISOString(),
  };
  return { client, data, mandate, block, observation };
}

test("shows historical identity separately from current authority", async () => {
  const { client, data, observation } = fixture();
  const result = await readMandate(client, deployment, 1n, observation);
  assert.equal(result.authorization, "Active");
  assert.equal(result.enrollment.expired, true);
  assert.equal(result.enrollment.currentIssuerEpoch, "2");
  assert.match(result.observation.label, /trusted attester/);
  data.isEpochQuarantined = true;
  assert.equal(
    (await readMandate(client, deployment, 1n, observation)).authorization,
    "Quarantined",
  );
});

test("withholds identity label without matching observation and rejects wrong deployment", async () => {
  const { client, data, observation } = fixture();
  observation.evidenceDigest = hash;
  assert.equal(
    (await readMandate(client, deployment, 1n, observation)).observation,
    null,
  );
  data.owner = passport;
  await assert.rejects(
    readMandate(client, deployment, 1n, observation),
    /binding/,
  );
});

test("rejects wrong chain and a reorganized source block", async () => {
  const { client, observation } = fixture();
  client.getChainId = async () => 1;
  await assert.rejects(
    readMandate(client, deployment, 1n, observation),
    /chain/,
  );
  client.getChainId = async () => 400;
  let calls = 0;
  client.getBlock = async () => ({
    number: 100n,
    hash: calls++ ? `0x${"ff".repeat(32)}` : hash,
    timestamp: 1600n,
  });
  await assert.rejects(
    readMandate(client, deployment, 1n, observation),
    /reorganized/,
  );
});
