import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeFunctionData, keccak256, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import vaultAbi from "../web/shared/abi/GuardianVault.json" with { type: "json" };
import { createCloudflareVendorHandlers } from "../web/server/vendor/cloudflare.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

async function fixture(t) {
  const { db } = await openTestD1(t, {
    only: [
      "0001_identity.sql",
      "0002_vendor_proofs.sql",
      "0013_tenant_vaults.sql",
      "0016_tenant_limits.sql",
    ],
  });
  const owner = privateKeyToAccount(`0x${"01".repeat(32)}`);
  const vendor = privateKeyToAccount(`0x${"02".repeat(32)}`);
  const payout = privateKeyToAccount(`0x${"03".repeat(32)}`);
  const vault = "0x1111111111111111111111111111111111111111";
  const identityRegistry = "0x2222222222222222222222222222222222222222";
  const passportRegistry = "0x3333333333333333333333333333333333333333";
  const timestamp = 1_700_000_000;
  const token = "a".repeat(43);
  await db
    .prepare("INSERT INTO owner_sessions VALUES (?,?,?,?,?)")
    .bind(
      createHash("sha256").update(token).digest("hex"),
      owner.address,
      timestamp * 1000 + 100000,
      "challenge",
      timestamp * 1000,
    )
    .run();
  const vaultCode = "0x6001";
  const state = {
    chainId: 400,
    owner: owner.address,
    version: 4n,
    active: false,
    timestamp: BigInt(timestamp),
    reorg: false,
  };
  const client = {
    async getChainId() {
      return state.chainId;
    },
    async getCode() {
      return vaultCode;
    },
    async getBlock({ blockTag }) {
      return {
        number: 12n,
        hash: blockTag === "latest" || !state.reorg ? "0xblock" : "0xother",
        timestamp: state.timestamp,
      };
    },
    async readContract({ functionName }) {
      if (functionName === "owner") return state.owner;
      if (functionName === "approvedPayees")
        return [
          zeroAddress,
          state.version,
          state.active,
          `0x${"00".repeat(32)}`,
        ];
      throw new Error("Unexpected read");
    },
  };
  const origin = "https://guardian.example";
  const handlers = createCloudflareVendorHandlers({
    db,
    client,
    now: () => timestamp * 1000,
    config: { chainId: 400, origin },
    env: {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_DEPLOYMENT_JSON: JSON.stringify({
        chainId: 400,
        vault,
        owner: owner.address,
        identityRegistry,
        passportRegistry,
        contracts: {
          GuardianVault: {
            runtimeHash: keccak256(vaultCode),
            receipt: { blockNumber: "12" },
          },
        },
        deploymentTransactions: { vault: `0x${"ab".repeat(32)}` },
      }),
    },
    requireCurrentVaultBuild: async () => {},
  });
  const request = (
    body,
    { cookie = `guardian_session=${token}`, requestOrigin = origin } = {},
  ) =>
    new Request(origin, {
      method: "POST",
      headers: {
        origin: requestOrigin,
        host: "guardian.example",
        cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return { db, owner, vendor, payout, handlers, request, state };
}

test("Cloudflare supplier proof binds both signers and remains idempotent under retries", async (t) => {
  const f = await fixture(t);
  const issued = await f.handlers.challenge(
    f.request({
      supplierId: " Example-Tools ",
      vendorKey: f.vendor.address,
      payoutAddress: f.payout.address,
    }),
  );
  assert.equal(issued.status, 200);
  const challenge = await issued.json();
  assert.equal(challenge.supplierId, "example-tools");
  assert.equal(challenge.typedData.message.proofVersion, "5");
  const payload = {
    challengeId: challenge.challengeId,
    vendorSignature: await f.vendor.signTypedData(challenge.typedData),
    payoutSignature: await f.payout.signTypedData(challenge.typedData),
  };
  const responses = await Promise.all([
    f.handlers.proof(f.request(payload)),
    f.handlers.proof(f.request(payload)),
  ]);
  assert.deepEqual(
    responses.map((r) => r.status),
    [200, 200],
  );
  const proofs = await Promise.all(responses.map((r) => r.json()));
  assert.deepEqual(proofs[0], proofs[1]);
  assert.equal(
    JSON.stringify(proofs[0]).includes(payload.vendorSignature),
    false,
  );
  assert.equal(
    (
      await f.db
        .prepare("SELECT COUNT(*) AS count FROM vendor_registration_proofs")
        .first()
    ).count,
    1,
  );
  const decoded = decodeFunctionData({
    abi: vaultAbi,
    data: proofs[0].transaction.data,
  });
  assert.equal(decoded.functionName, "approvePayee");
  assert.equal(decoded.args[3], 4n);
  assert.equal(decoded.args[4], BigInt(challenge.deadline));
  assert.equal(
    (await f.handlers.proof(f.request({ ...payload, payoutSignature: null })))
      .status,
    400,
  );
});

test("Cloudflare supplier proof rejects missing sessions, stale authority and reorganization", async (t) => {
  const f = await fixture(t);
  const input = {
    supplierId: "demo",
    vendorKey: f.vendor.address,
    payoutAddress: f.vendor.address,
  };
  assert.equal(
    (await f.handlers.challenge(f.request(input, { cookie: "" }))).status,
    400,
  );
  assert.equal(
    (
      await f.handlers.challenge(
        f.request(input, { requestOrigin: "https://other.example" }),
      )
    ).status,
    400,
  );
  f.state.reorg = true;
  assert.equal((await f.handlers.challenge(f.request(input))).status, 400);
  f.state.reorg = false;
  const challenge = await (await f.handlers.challenge(f.request(input))).json();
  const payload = {
    challengeId: challenge.challengeId,
    vendorSignature: await f.vendor.signTypedData(challenge.typedData),
  };
  f.state.version = 5n;
  assert.equal((await f.handlers.proof(f.request(payload))).status, 400);
  f.state.version = 4n;
  f.state.timestamp = BigInt(challenge.deadline);
  assert.equal((await f.handlers.proof(f.request(payload))).status, 400);
  assert.equal(
    (
      await f.db
        .prepare("SELECT COUNT(*) AS count FROM vendor_registration_proofs")
        .first()
    ).count,
    0,
  );
});

test("Cloudflare supplier proof refuses a wallet that does not own the vault", async (t) => {
  const f = await fixture(t);
  const stranger = privateKeyToAccount(`0x${"09".repeat(32)}`);
  const strangerToken = "b".repeat(43);
  await f.db
    .prepare("INSERT INTO owner_sessions VALUES (?,?,?,?,?)")
    .bind(
      createHash("sha256").update(strangerToken).digest("hex"),
      stranger.address,
      1_700_000_000 * 1000 + 100000,
      "challenge",
      1_700_000_000 * 1000,
    )
    .run();
  const input = {
    supplierId: "demo",
    vendorKey: f.vendor.address,
    payoutAddress: f.vendor.address,
  };
  const asStranger = { cookie: `guardian_session=${strangerToken}` };
  // A wallet with no vault cannot start a proof, and naming the owner's vault does not help.
  assert.equal(
    (await f.handlers.challenge(f.request(input, asStranger))).status,
    400,
  );
  const vault = "0x1111111111111111111111111111111111111111";
  assert.equal(
    (await f.handlers.challenge(f.request({ ...input, vault }, asStranger)))
      .status,
    400,
  );
  // The owner's challenge cannot be finished by another wallet.
  const challenge = await (await f.handlers.challenge(f.request(input))).json();
  const payload = {
    challengeId: challenge.challengeId,
    vendorSignature: await f.vendor.signTypedData(challenge.typedData),
  };
  assert.equal(
    (await f.handlers.proof(f.request(payload, asStranger))).status,
    400,
  );
  assert.equal(
    (
      await f.db
        .prepare("SELECT COUNT(*) AS count FROM vendor_registration_proofs")
        .first()
    ).count,
    0,
  );
  assert.equal((await f.handlers.proof(f.request(payload))).status, 200);
});
