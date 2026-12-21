import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { register } from "node:module";
import test from "node:test";
import {
  decodeEventLog,
  getAddress,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { signOwnerClaim } from "../web/server/identity/claim-signer.mjs";
import { issueCredential } from "../web/server/agents/credentials.mjs";
import { supplierStatus } from "../web/server/agents/supplier-status.mjs";
import { vaultSummary } from "../web/server/agents/vault-summary.mjs";
import { readVaultSummary } from "../web/server/agents/vault-summary.mjs";
import { authorizeVaultAccess } from "../web/server/vaults/access.mjs";
import { selectAgent } from "../web/server/vaults/agents.mjs";
import { paymentIntentDigest } from "../web/shared/typed-data.mjs";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "./helpers/anvil.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

register("./helpers/alias-hooks.mjs", import.meta.url);

const origin = "https://guardian.example";
const issuerKey = `0x${"09".repeat(32)}`;
const DAY = 86_400n;

test("readVaultSummary: reads an older vault build without a review threshold as null", async () => {
  const vault = "0x1111111111111111111111111111111111111111";
  const signer = "0x4444444444444444444444444444444444444444";
  const missing = Object.assign(new Error("no data"), {
    walk: (check) =>
      check({ name: "ContractFunctionZeroDataError" }) ? {} : null,
  });
  const make = (threshold) => ({
    getBlock: async () => ({ number: 10n, timestamp: DAY * 3n + 5n }),
    getBalance: async () => 900n,
    readContract: async ({ functionName, args }) => {
      if (functionName === "reviewThreshold") {
        if (threshold === "absent") throw missing;
        if (threshold === "rpc") throw new Error("socket closed");
        return threshold;
      }
      if (functionName === "spent") {
        assert.equal(args[0], 3n);
        return 40n;
      }
      return {
        supportedAsset: zeroAddress,
        frozen: false,
        perTxCap: 100n,
        dailyCap: 500n,
      }[functionName];
    },
  });
  const access = {
    vault,
    mandate: {
      agentId: "7",
      signer,
      expiresAt: "1900000000",
      authorization: "Active",
    },
  };
  const summary = await readVaultSummary({
    client: make("absent"),
    access,
    chainId: 31337,
  });
  assert.equal(summary.reviewThreshold, null);
  assert.equal(summary.spentToday, "40");
  assert.equal(summary.dailyResetsAt, new Date(4 * 86_400_000).toISOString());
  assert.equal(
    summary.mandate.expiresAt,
    new Date(1_900_000_000_000).toISOString(),
  );
  assert.equal(
    (await readVaultSummary({ client: make(0n), access, chainId: 31337 }))
      .reviewThreshold,
    null,
  );
  assert.equal(
    (await readVaultSummary({ client: make(75n), access, chainId: 31337 }))
      .reviewThreshold,
    "75",
  );
  // A failed RPC call is an error, not a missing getter.
  await assert.rejects(
    readVaultSummary({ client: make("rpc"), access, chainId: 31337 }),
    /socket closed/,
  );
});

test(
  "agent read routes: vault summary and supplier status",
  { timeout: 300000 },
  async (t) => {
    const anvil = await startAnvil(t, { args: ["--base-fee", "1"] });
    const { client } = anvil;
    const [admin, alice, bob] = ["1", "2", "3"].map(account);
    const agentA = account("5");
    const agentB = account("6");
    const payout = account("8");
    await fund(client, [admin, alice, bob, agentA]);
    const set = await deployRegistrySet(anvil, admin);
    const issuer = privateKeyToAccount(issuerKey);
    const send = async (signer, address, name, functionName, args, value) => {
      const hash = await set.wallet(signer).writeContract({
        address,
        abi: set.artifacts[name].abi,
        functionName,
        args,
        value,
      });
      return client.waitForTransactionReceipt({ hash });
    };
    await send(
      admin,
      set.identity,
      "IdentityAttestationRegistry",
      "rotateIssuer",
      [
        keccak256(stringToHex("Guardian Phase 1 testnet attester")),
        issuer.address,
      ],
    );
    const { db } = await openTestD1(t);
    const platformJson = JSON.stringify(set.manifest);
    const appEnv = {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_PLATFORM_JSON: platformJson,
    };
    const config = {
      origin,
      rpcUrl: anvil.url,
      chainId: 31337,
      confirmations: 1,
    };

    const tenants = {};
    for (const [name, owner, agent] of [
      ["alice", alice, agentA],
      ["bob", bob, agentB],
    ]) {
      const vault = getAddress(await set.createVault(owner, 1));
      await send(
        owner,
        vault,
        "GuardianVault",
        "depositNative",
        [],
        10_000_000n,
      );
      await send(owner, vault, "GuardianVault", "setSpendingCaps", [
        100_000n,
        1_000_000n,
      ]);
      const payeeId = keccak256(stringToHex(`${name}-supplier`));
      const block = await client.getBlock({ blockTag: "latest" });
      await send(owner, vault, "GuardianVault", "approvePayee", [
        payeeId,
        payout.address,
        keccak256(stringToHex(`${name}-proof`)),
        0n,
        block.timestamp + 3600n,
      ]);
      const token = randomBytes(32).toString("base64url");
      await db
        .prepare(
          "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES (?,?,?,?,0)",
        )
        .bind(
          createHash("sha256").update(token).digest("hex"),
          owner.address,
          Date.now() + 3_600_000,
          "c",
        )
        .run();
      tenants[name] = { name, owner, agent, vault, payeeId, token };
    }
    const lookup = async () => {
      const block = await client.getBlock({ blockTag: "latest" });
      const checkedAt = new Date(
        (Number(block.timestamp) - 1) * 1000,
      ).toISOString();
      const privateEvidence = { checkedAt, record: "test" };
      return {
        status: "associated",
        checkedAt,
        evidenceDigest: createHash("sha256")
          .update(JSON.stringify(privateEvidence))
          .digest("hex"),
        privateEvidence,
      };
    };
    async function enroll(tenant) {
      const signed = await signOwnerClaim({
        env: {
          EXPECTED_EVM_CHAIN_ID: "31337",
          EVM_RPC_URL: anvil.url,
          GUARDIAN_PLATFORM_JSON: platformJson,
          GUARDIAN_ISSUER_PRIVATE_KEY: issuerKey,
        },
        client,
        lookup,
        input: {
          owner: tenant.owner.address,
          vault: tenant.vault,
          network: "testnet",
          layer: "hub",
        },
      });
      const latest = await client.getBlock({ blockTag: "latest" });
      const receipt = await send(
        tenant.owner,
        set.passport,
        "AgentPassportRegistry",
        "enroll",
        [
          tenant.vault,
          tenant.agent.address,
          latest.timestamp + 86400n,
          0n,
          {
            ...signed.claim,
            epoch: BigInt(signed.claim.epoch),
            checkedAt: BigInt(signed.claim.checkedAt),
            issuedAt: BigInt(signed.claim.issuedAt),
            expiresAt: BigInt(signed.claim.expiresAt),
            nonce: BigInt(signed.claim.nonce),
          },
          signed.signature,
        ],
      );
      return receipt.logs
        .map((log) => {
          try {
            return decodeEventLog({
              abi: set.artifacts.AgentPassportRegistry.abi,
              ...log,
            });
          } catch {
            return null;
          }
        })
        .find((e) => e?.eventName === "AgentRegistered")
        .args.agentId.toString();
    }
    const { alice: A, bob: B } = tenants;
    for (const tenant of [A, B]) {
      await authorizeVaultAccess({
        request: new Request(`${origin}/api/owner/vault`, {
          headers: {
            cookie: `guardian_session=${tenant.token}`,
            "x-guardian-vault": tenant.vault,
          },
        }),
        state: { env: appEnv },
        config,
        client,
        discoverInterval: 0,
        vault: tenant.vault,
      });
      tenant.agentId = await enroll(tenant);
      await selectAgent(db, 31337, tenant.vault, {
        agentId: tenant.agentId,
        signer: tenant.agent.address,
        enrolledBlock: 1,
      });
    }
    const issue = async (tenant, scopes) =>
      issueCredential(db, {
        chainId: 31337,
        vault: tenant.vault,
        owner: tenant.owner.address,
        agentId: tenant.agentId,
        signer: tenant.agent.address,
        scopes,
        days: 1,
        mandateExpiresAt: Date.now() + 3_600_000,
      });
    const issuedA = await issue(A, ["status"]);
    A.credential = issuedA.token;
    A.payOnly = (await issue(A, ["payments", "proposals"])).token;
    B.credential = (await issue(B, ["status"])).token;

    let caller = 0;
    const call = async (path, token, { now } = {}) => {
      caller += 1;
      const request = new Request(`${origin}${path}`, {
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          // Each call from its own network, so the per-network limit is not hit.
          "cf-connecting-ip": `10.${caller >> 8}.${caller & 255}.1`,
        },
      });
      const context = { request, env: appEnv, config, client, now };
      const match = path.match(/^\/api\/v1\/agent\/suppliers\/(.*)$/);
      const response = match
        ? await supplierStatus(context, match[1])
        : await vaultSummary(context);
      return { response, body: await response.clone().json() };
    };
    const vaultOf = (tenant, token = tenant.credential, options) =>
      call("/api/v1/agent/vault", token, options);
    const supplier = (tenant, id, token = tenant.credential) =>
      call(`/api/v1/agent/suppliers/${id}`, token);

    // Response shape, headers and the chain values.
    {
      const { response, body } = await vaultOf(A);
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(response.headers.get("cache-control"), "no-store, private");
      assert.equal(response.headers.get("guardian-api-version"), "1");
      assert.deepEqual(Object.keys(body).sort(), [
        "asset",
        "balance",
        "chainId",
        "dailyCap",
        "dailyResetsAt",
        "frozen",
        "mandate",
        "perPaymentCap",
        "reviewThreshold",
        "spentToday",
        "vault",
      ]);
      assert.equal(body.vault, A.vault);
      assert.equal(body.chainId, 31337);
      assert.equal(body.asset.decimals, 18);
      assert.equal(typeof body.asset.symbol, "string");
      assert.equal(body.frozen, false);
      assert.equal(body.balance, "10000000");
      assert.equal(body.perPaymentCap, "100000");
      assert.equal(body.dailyCap, "1000000");
      assert.equal(body.spentToday, "0");
      assert.equal(body.reviewThreshold, null);
      const latest = await client.getBlock({ blockTag: "latest" });
      assert.equal(
        body.dailyResetsAt,
        new Date(
          Number((latest.timestamp / DAY + 1n) * DAY) * 1000,
        ).toISOString(),
      );
      assert.deepEqual(body.mandate, {
        mandateId: A.agentId,
        agentId: A.agentId,
        signer: A.agent.address,
        expiresAt: body.mandate.expiresAt,
        status: "active",
      });
      assert.ok(Date.parse(body.mandate.expiresAt) > Date.now());
      // The other tenant sees its own vault only.
      assert.equal((await vaultOf(B)).body.vault, B.vault);
    }

    // Spending arithmetic: a payment the agent signs moves balance and spentToday.
    const pay = async (tenant, amount, nonce) => {
      const block = await client.getBlock({ blockTag: "latest" });
      const intent = {
        agentId: BigInt(tenant.agentId),
        agentSigner: tenant.agent.address,
        asset: zeroAddress,
        payeeId: tenant.payeeId,
        payeeVersion: 1n,
        proposedRecipient: payout.address,
        amount,
        nonce,
        deadline: block.timestamp + 600n,
        policyVersion: await client.readContract({
          address: tenant.vault,
          abi: set.artifacts.GuardianVault.abi,
          functionName: "policyVersion",
        }),
        purposeHash: keccak256(stringToHex("Invoice")),
      };
      const signature = await tenant.agent.sign({
        hash: paymentIntentDigest(31337, tenant.vault, intent),
      });
      return send(admin, tenant.vault, "GuardianVault", "requestPayment", [
        intent,
        signature,
      ]);
    };
    await pay(A, 40_000n, 1n);
    await pay(A, 2_500n, 2n);
    {
      const { body } = await vaultOf(A);
      assert.equal(body.spentToday, "42500");
      assert.equal(body.balance, String(10_000_000n - 42_500n));
      assert.equal(BigInt(body.dailyCap) - BigInt(body.spentToday), 957_500n);
      assert.equal((await vaultOf(B)).body.spentToday, "0");
    }

    // The review threshold is reported when set.
    await send(A.owner, A.vault, "GuardianVault", "setReviewThreshold", [
      50_000n,
    ]);
    assert.equal((await vaultOf(A)).body.reviewThreshold, "50000");

    // Supplier status: active, unknown, no leaks, invalid ID.
    {
      const { response, body } = await supplier(A, A.payeeId);
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(response.headers.get("cache-control"), "no-store, private");
      assert.deepEqual(body, {
        displayId: A.payeeId,
        known: true,
        status: "active",
        approvedAddress: payout.address,
        version: 1,
      });
      // The same ID in upper case is the same supplier, answered in lower case.
      const upper = `0x${A.payeeId.slice(2).toUpperCase()}`;
      assert.deepEqual((await supplier(A, upper)).body, body);
      // Another tenant's supplier is unknown here, and nothing else is returned.
      const other = await supplier(A, B.payeeId);
      assert.equal(other.response.status, 200);
      assert.deepEqual(other.body, {
        displayId: B.payeeId,
        known: false,
        status: "unknown",
        approvedAddress: null,
        version: null,
      });
      const never = `0x${"ab".repeat(32)}`;
      assert.equal((await supplier(A, never)).body.known, false);
      for (const text of [JSON.stringify(body), JSON.stringify(other.body)]) {
        assert.ok(!text.toLowerCase().includes(A.owner.address.toLowerCase()));
        assert.ok(!text.toLowerCase().includes(B.owner.address.toLowerCase()));
        assert.ok(!text.toLowerCase().includes(B.vault.toLowerCase()));
      }
      for (const bad of [
        "0x12",
        `${A.payeeId}00`,
        "nothex",
        "0x" + "g".repeat(64),
      ]) {
        const result = await supplier(A, bad);
        assert.equal(result.response.status, 400, bad);
        assert.equal(result.body.code, "invalid_request");
      }
    }

    // Credentials: scope, wrong, expired and revoked.
    for (const run of [
      (token, options) => vaultOf(A, token, options),
      (token) => supplier(A, A.payeeId, token),
    ]) {
      const missingScope = await run(A.payOnly);
      assert.equal(missingScope.response.status, 403);
      assert.equal(missingScope.body.code, "scope_missing");
      assert.equal((await run(null)).response.status, 401);
      const wrong = await run(`gak_${randomBytes(32).toString("base64url")}`);
      assert.equal(wrong.response.status, 401);
      assert.equal(wrong.body.code, "credential_invalid");
      assert.equal((await run(B.credential)).response.status, 200);
    }
    {
      const expired = await vaultOf(A, A.credential, {
        now: Date.now() + 2 * 3_600_000,
      });
      assert.equal(expired.response.status, 401);
      assert.equal(expired.body.code, "credential_invalid");
    }

    // A frozen vault is still readable and says so.
    await send(A.owner, A.vault, "GuardianVault", "setFrozen", [true]);
    {
      const { response, body } = await vaultOf(A);
      assert.equal(response.status, 200);
      assert.equal(body.frozen, true);
      assert.equal(body.mandate.status, "frozen");
    }
    await send(A.owner, A.vault, "GuardianVault", "setFrozen", [false]);
    assert.equal((await vaultOf(A)).body.mandate.status, "active");

    // A revoked supplier is inactive and has no approved address.
    await send(A.owner, A.vault, "GuardianVault", "revokePayee", [A.payeeId]);
    assert.deepEqual((await supplier(A, A.payeeId)).body, {
      displayId: A.payeeId,
      known: true,
      status: "inactive",
      approvedAddress: null,
      version: 2,
    });

    // Revoking the credential stops reads.
    await db
      .prepare(
        "UPDATE agent_credentials SET revoked_at = ? WHERE credential_id = ?",
      )
      .bind(Date.now(), issuedA.credential.credentialId)
      .run();
    {
      const revoked = await vaultOf(A);
      assert.equal(revoked.response.status, 401);
      assert.equal(revoked.body.code, "credential_invalid");
    }

    // An inactive mandate stops reads for every route.
    await send(B.owner, set.passport, "AgentPassportRegistry", "revoke", [
      BigInt(B.agentId),
    ]);
    for (const result of [await vaultOf(B), await supplier(B, B.payeeId)]) {
      assert.equal(result.response.status, 403);
      assert.equal(result.body.code, "mandate_inactive");
      assert.equal(
        result.response.headers.get("cache-control"),
        "no-store, private",
      );
    }
  },
);
