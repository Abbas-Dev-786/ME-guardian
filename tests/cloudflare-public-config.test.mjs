import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { preparePublicConfig } from "../scripts/prepare-cloudflare-public-config.mjs";
import { ME_ID_PRESENT } from "../web/shared/typed-data.mjs";

test("public configuration validates evidence and does not export private observation", async () => {
  const owner = "0x0000000000000000000000000000000000000001";
  const vault = "0x0000000000000000000000000000000000000002";
  const passport = "0x0000000000000000000000000000000000000003";
  const identity = "0x0000000000000000000000000000000000000004";
  const signer = "0x0000000000000000000000000000000000000005";
  const issuerId = `0x${"11".repeat(32)}`;
  const claimHash = `0x${"22".repeat(32)}`;
  const checkedAt = "2026-01-01T00:00:00.000Z";
  const seconds = BigInt(Date.parse(checkedAt) / 1000);
  const privateEvidence = JSON.stringify({
    sensitive: "private-data",
    checkedAt,
  });
  const evidenceDigest = `0x${createHash("sha256").update(privateEvidence).digest("hex")}`;
  const mandate = {
    owner,
    vault,
    signer,
    issuerId,
    epoch: 1n,
    claimHash,
    expiresAt: seconds + 700n,
    revoked: false,
  };
  const claim = {
    owner,
    issuerId,
    epoch: 1n,
    claimType: ME_ID_PRESENT,
    checkedAt: seconds,
    issuedAt: seconds + 1n,
    expiresAt: seconds + 600n,
    evidenceDigest,
  };
  const manifest = {
    chainId: 400,
    owner,
    vault,
    passportRegistry: passport,
    identityRegistry: identity,
    issuer: { id: issuerId },
  };
  let observationEvidence = privateEvidence;
  const db = {
    prepare: (sql) => ({
      bind: () => ({
        first: async () =>
          sql.includes("guardian_owner_settings")
            ? { setting_value: "2" }
            : {
                checked_at: checkedAt,
                evidence_digest: evidenceDigest.slice(2),
                private_evidence: observationEvidence,
              },
      }),
    }),
  };
  const client = {
    getChainId: async () => 400,
    getBlock: async () => ({
      number: 8n,
      hash: claimHash,
      timestamp: seconds + 2n,
    }),
    readContract: async ({ functionName }) =>
      ({
        getMandate: mandate,
        getClaim: claim,
        owner,
        passportRegistry: passport,
        identityRegistry: identity,
        frozen: false,
        issuers: [owner, 1n],
        isEpochQuarantined: false,
        revokedClaims: false,
        hashClaim: claimHash,
      })[functionName],
  };
  const args = {
    manifest,
    db,
    client,
    settings: { EXPECTED_EVM_CHAIN_ID: "400" },
  };
  const result = await preparePublicConfig(args);
  assert.equal(result.GUARDIAN_AGENT_ID, "2");
  assert.equal(result.GUARDIAN_AGENT_SIGNER_ADDRESS, signer);
  assert.equal(JSON.stringify(result).includes("private-data"), false);
  observationEvidence = JSON.stringify({ sensitive: "altered" });
  await assert.rejects(
    preparePublicConfig(args),
    /Matching identity observation/,
  );
});
