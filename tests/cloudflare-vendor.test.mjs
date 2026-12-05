import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { decodeFunctionData, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import vaultAbi from "../web/shared/abi/GuardianVault.json" with { type: "json" };
import { createCloudflareVendorHandlers } from "../web/server/vendor/cloudflare.mjs";

function fixture(t) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    readFileSync(
      new URL("../web/migrations/0001_identity.sql", import.meta.url),
      "utf8",
    ),
  );
  sqlite.exec(
    readFileSync(
      new URL("../web/migrations/0002_vendor_proofs.sql", import.meta.url),
      "utf8",
    ),
  );
  t.after(() => sqlite.close());
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql,
            args,
            async run() {
              const r = sqlite.prepare(sql).run(...args);
              return { meta: { changes: Number(r.changes) } };
            },
            async first() {
              return sqlite.prepare(sql).get(...args) ?? null;
            },
          };
        },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map(({ sql, args }) => {
          const r = sqlite.prepare(sql).run(...args);
          return { meta: { changes: Number(r.changes) } };
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const owner = privateKeyToAccount(`0x${"01".repeat(32)}`);
  const vendor = privateKeyToAccount(`0x${"02".repeat(32)}`);
  const payout = privateKeyToAccount(`0x${"03".repeat(32)}`);
  const vault = "0x1111111111111111111111111111111111111111";
  const identityRegistry = "0x2222222222222222222222222222222222222222";
  const passportRegistry = "0x3333333333333333333333333333333333333333";
  const timestamp = 1_700_000_000;
  const token = "a".repeat(43);
  sqlite
    .prepare("INSERT INTO owner_sessions VALUES (?,?,?,?,?)")
    .run(
      createHash("sha256").update(token).digest("hex"),
      owner.address,
      timestamp * 1000 + 100000,
      "challenge",
      timestamp * 1000,
    );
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
    expectedOwner: owner.address,
    manifest: JSON.stringify({
      chainId: 400,
      vault,
      identityRegistry,
      passportRegistry,
    }),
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
  return { sqlite, owner, vendor, payout, handlers, request, state };
}

test("Cloudflare supplier proof binds both signers and remains idempotent under retries", async (t) => {
  const f = fixture(t);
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
    f.sqlite
      .prepare("SELECT COUNT(*) AS count FROM vendor_registration_proofs")
      .get().count,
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
  const f = fixture(t);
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
    f.sqlite
      .prepare("SELECT COUNT(*) AS count FROM vendor_registration_proofs")
      .get().count,
    0,
  );
});
