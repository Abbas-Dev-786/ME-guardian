import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import relayerWorker from "../../web/cloudflare/payment-relayer-worker.mjs";
import { signOwnerClaim } from "../../web/server/identity/claim-signer.mjs";
import { authorizeVaultAccess } from "../../web/server/vaults/access.mjs";
import { selectAgent } from "../../web/server/vaults/agents.mjs";
import { issueCredential } from "../../web/server/agents/credentials.mjs";
import * as v1 from "../../web/server/agents/v1.mjs";
import { readPaymentReceipt } from "../../web/server/verification/payment-receipt.mjs";
import { settleMinedRelays } from "../../web/server/payments/relayer-queue.mjs";
import { createGuardianAgent } from "guardian-agent-mcp/client";
import {
  account,
  deployRegistrySet,
  fund,
  startAnvil,
} from "../helpers/anvil.mjs";
import { openTestD1 } from "../helpers/d1.mjs";

register("../helpers/alias-hooks.mjs", import.meta.url);
const { resolveDecisionDeployment } =
  await import("../../web/server/verification/receipt.mjs");

// A payment over the owner-review threshold is held by the vault. The held
// outcome must show in the agent API, the owner approval must finish the same
// operation, and the finalization transaction must verify.
const origin = "https://guardian.example";
const issuerKey = `0x${"09".repeat(32)}`;
const relayerKey = `0x${"07".repeat(32)}`;
const relayerToken = "r".repeat(48);
const jobsToken = "j".repeat(48);

test(
  "owner review holds: gas ceiling, queue settlement, held, paid, declined and expired, each verified",
  { timeout: 300000 },
  async (t) => {
    const anvil = await startAnvil(t, { args: ["--base-fee", "1"] });
    const { client } = anvil;
    const [admin, alice, bob] = ["1", "2", "3"].map(account);
    const agentA = account("5");
    const agentB = account("6");
    const payout = account("8");
    const relayer = privateKeyToAccount(relayerKey);
    await fund(client, [admin, alice, bob, relayer]);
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
    const relayerEnv = {
      GUARDIAN_IDENTITY_DB: db,
      EXPECTED_EVM_CHAIN_ID: "31337",
      EVM_RPC_URL: anvil.url,
      GUARDIAN_PLATFORM_JSON: platformJson,
      GUARDIAN_RELAYER_PRIVATE_KEY: relayerKey,
      GUARDIAN_RELAYER_GAS_LIMIT: "700000",
      GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
      GUARDIAN_RELAYER_TENANT_DAILY_WEI: "9000000000000000",
      GUARDIAN_RELAYER_GLOBAL_DAILY_WEI: "9000000000000000",
    };
    // A stand-in for the private jobs Worker: jobs keyed by owner, vault and
    // operation ID, as the real store keys them.
    const jobs = new Map();
    const jobsBinding = {
      fetch: async (url, init) => {
        assert.equal(init.headers.authorization, `Bearer ${jobsToken}`);
        const input = JSON.parse(init.body);
        if (input.action === "create") {
          const key = `${input.owner}|${input.vault}|${input.operationId}`;
          if (!jobs.has(key))
            jobs.set(key, {
              jobId: randomUUID(),
              owner: input.owner,
              chainId: input.chainId,
              vault: input.vault,
              operationId: input.operationId,
              status: "proposal-ready",
              proposal: { amount: "0.00000000000003", purpose: "Invoice 7" },
              model: { raw: "model output" },
              createdAt: Date.now(),
              updatedAt: Date.now(),
            });
          return Response.json(jobs.get(key));
        }
        if (input.action === "get") {
          const job = [...jobs.values()].find(
            (j) =>
              j.jobId === input.jobId &&
              j.owner === input.owner &&
              j.vault === input.vault,
          );
          return Response.json(job || null);
        }
        return Response.json({ error: "unknown" }, { status: 400 });
      },
    };
    const appEnv = {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_PLATFORM_JSON: platformJson,
      GUARDIAN_PAYMENT_MAX_BASE_UNITS: "1000000",
      GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
      GUARDIAN_RELAYER: {
        fetch: (url, init) =>
          relayerWorker.fetch(new Request(url, init), relayerEnv),
      },
      GUARDIAN_JOBS: jobsBinding,
      GUARDIAN_JOBS_SERVICE_TOKEN: jobsToken,
    };
    const config = {
      origin,
      rpcUrl: anvil.url,
      chainId: 31337,
      confirmations: 1,
    };

    // Two tenants with a funded vault, caps, an approved supplier and an agent.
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
      const event = receipt.logs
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
        .find((e) => e?.eventName === "AgentRegistered");
      return event.args.agentId.toString();
    }
    const { alice: A, bob: B } = tenants;
    for (const tenant of [A, B]) {
      // Discover the vault the way an owner page visit does.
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
    const credentialFor = async (tenant, scopes) =>
      (
        await issueCredential(db, {
          chainId: 31337,
          vault: tenant.vault,
          owner: tenant.owner.address,
          agentId: tenant.agentId,
          signer: tenant.agent.address,
          scopes,
          days: 1,
          mandateExpiresAt: Date.now() + 3_600_000,
        })
      ).token;
    A.credential = await credentialFor(A, ["payments", "status", "proposals"]);
    B.credential = await credentialFor(B, ["payments", "status", "proposals"]);

    // The HTTP surface, served by the v1 handlers.
    const verify = async (hash) => {
      const deployment = await resolveDecisionDeployment(
        client,
        config,
        hash,
        {
          chainId: 31337,
          identityRegistry: set.identity,
          passportRegistry: set.passport,
          vault: zeroAddress,
        },
        { GUARDIAN_PLATFORM_JSON: platformJson },
      );
      return readPaymentReceipt(client, deployment, hash, 1);
    };
    let caller = 0;
    const fetcher = async (url, init = {}) => {
      // Each call from its own client network, so this test measures the
      // credential's limits, not the per-network one.
      caller += 1;
      const request = new Request(url, {
        ...init,
        headers: {
          ...(init.headers || {}),
          "cf-connecting-ip": `10.${caller >> 8}.${caller & 255}.1`,
        },
      });
      const context = { request, env: appEnv, config, client };
      const path = new URL(url).pathname;
      let match;
      if (path === "/api/v1/agent/payment-requests")
        return v1.paymentRequest(context);
      if (path === "/api/v1/agent/payment-signatures")
        return v1.paymentSignature(context);
      if ((match = path.match(/^\/api\/v1\/agent\/payments\/(.+)$/)))
        return v1.paymentStatus(context, match[1]);
      if ((match = path.match(/^\/api\/v1\/agent\/receipts\/(.+)$/)))
        return v1.receipt(context, match[1], verify);
      if (path === "/api/v1/agent/proposals") return v1.createProposal(context);
      if ((match = path.match(/^\/api\/v1\/agent\/proposals\/(.+)$/)))
        return v1.getProposal(context, match[1]);
      throw new Error(`Unexpected ${path}`);
    };
    const agentOf = (tenant, overrides = {}) =>
      createGuardianAgent({
        baseUrl: origin,
        chainId: 31337,
        vault: tenant.vault,
        credential: tenant.credential,
        account: tenant.agent,
        fetcher,
        sleep: () => new Promise((resolve) => setTimeout(resolve, 50)),
        ...overrides,
      });

    const status = (operationId) => agentOf(A).paymentStatus(operationId);
    const rowStatus = async (operationId) =>
      (
        await db
          .prepare("SELECT status FROM payment_operations WHERE operation_id=?")
          .bind(operationId)
          .first()
      ).status;
    const pay = (purpose, operationId = randomUUID()) =>
      agentOf(A).requestPayment({
        operationId,
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000005",
        purpose,
        // One invoice per operation: a retry of the same ID reuses it.
        invoiceReference: `INV-${operationId}`,
      });

    // Amounts at or above the threshold are held for the owner.
    await send(A.owner, A.vault, "GuardianVault", "setReviewThreshold", [1n]);

    // 1. A relayer gas ceiling below a held payment's cost refuses it before
    //    anything is sent, and the same operation ID pays once the ceiling is
    //    raised: a retry never needs a new ID.
    relayerEnv.GUARDIAN_RELAYER_GAS_LIMIT = "400000";
    const heldId = randomUUID();
    await assert.rejects(
      pay("Held invoice 1", heldId),
      (e) => e.status === 503,
    );
    relayerEnv.GUARDIAN_RELAYER_GAS_LIMIT = "700000";
    const held = await pay("Held invoice 1", heldId);
    assert.equal(held.operationId, heldId);
    const heldTx = await client.waitForTransactionReceipt({
      hash: held.transactionHash,
    });
    assert.ok(heldTx.gasUsed > 400000n, `held payment used ${heldTx.gasUsed}`);

    // 2. The shared relayer queue records the held outcome for an operation its
    //    owner never polls (another tenant's relay triggers it).
    assert.equal(await rowStatus(heldId), "submitted");
    const settled = await settleMinedRelays({
      env: appEnv,
      client,
      chainId: 31337,
      confirmations: 1,
      owner: B.owner.address,
      vault: B.vault,
    });
    assert.equal(settled, 1);
    assert.equal(await rowStatus(heldId), "held");

    // 3. The agent API reports held, and the request transaction verifies as held.
    assert.equal((await status(heldId)).status, "held");
    const heldReceipt = await verify(held.transactionHash);
    assert.equal(heldReceipt.status, "held");
    const requestHash = heldReceipt.requestHash;

    // 4. Approval alone does not pay; finalization does, and the same
    //    operation becomes executed with the paying transaction recorded.
    await send(A.owner, A.vault, "GuardianVault", "approveHeld", [requestHash]);
    assert.equal((await status(heldId)).status, "held");
    const finalized = await send(
      A.owner,
      A.vault,
      "GuardianVault",
      "finalizeHeld",
      [requestHash],
    );
    const paid = await status(heldId);
    assert.equal(paid.status, "confirmed-executed", JSON.stringify(paid));
    assert.equal(
      paid.settlementTransactionHash,
      finalized.transactionHash.toLowerCase(),
    );
    assert.equal(paid.transactionHash, held.transactionHash.toLowerCase());
    assert.notEqual(paid.movementSource, "held-finalized-unlocated");
    const settlement = await verify(finalized.transactionHash);
    assert.equal(settlement.status, "confirmed-executed");
    assert.equal(settlement.requestHash, requestHash);
    assert.equal(settlement.intent.amount, "50000");
    // A later read keeps the same result.
    assert.equal((await status(heldId)).status, "confirmed-executed");

    // A temporary RPC failure must not replace a verified settlement with a hold.
    const originalRead = client.readContract;
    client.readContract = async (args) => {
      const value = await originalRead(args);
      if (args.functionName === "getHeldPayment")
        return [value[0], 1, value[2]];
      return value;
    };
    try {
      assert.equal(
        (await status(heldId)).status,
        "confirmed-executed",
        "a stale hold state cannot override a canonical settlement",
      );
    } finally {
      client.readContract = originalRead;
    }
    // A positively identified reorganization may return the operation to a
    // hold and must discard the old settlement link.
    const originalGetBlock = client.getBlock;
    client.getBlock = async (args) => {
      const block = await originalGetBlock(args);
      if (args?.blockNumber === finalized.blockNumber)
        return { ...block, hash: `0x${"ff".repeat(32)}` };
      return block;
    };
    client.readContract = async (args) => {
      const value = await originalRead(args);
      return args.functionName === "getHeldPayment"
        ? [value[0], 1, value[2]]
        : value;
    };
    try {
      const reorganized = await status(heldId);
      assert.equal(reorganized.status, "held");
      assert.equal(reorganized.settlementTransactionHash, null);
    } finally {
      client.getBlock = originalGetBlock;
      client.readContract = originalRead;
    }
    assert.equal((await status(heldId)).status, "confirmed-executed");
    client.readContract = async (args) => {
      if (args.functionName === "getHeldPayment")
        throw new Error("RPC unavailable");
      return originalRead(args);
    };
    try {
      const unavailable = await status(heldId);
      assert.equal(unavailable.status, "confirmed-executed");
      assert.equal(
        unavailable.settlementTransactionHash,
        finalized.transactionHash.toLowerCase(),
      );
      assert.match(unavailable.statusDetail, /temporarily unavailable/);
      assert.equal(await rowStatus(heldId), "confirmed-executed");
    } finally {
      client.readContract = originalRead;
    }

    // 5. Declined: the operation ends as declined, with no transfer.
    const declined = await pay("Held invoice 2");
    await client.waitForTransactionReceipt({ hash: declined.transactionHash });
    assert.equal((await status(declined.operationId)).status, "held");
    await send(A.owner, A.vault, "GuardianVault", "declineHeld", [
      (await verify(declined.transactionHash)).requestHash,
    ]);
    const declinedStatus = await status(declined.operationId);
    assert.equal(declinedStatus.status, "held-declined");
    assert.equal(declinedStatus.settlementTransactionHash, null);

    // 6. Expired: a hold nobody acts on before its deadline ends as expired.
    const expiring = await pay("Held invoice 3");
    await client.waitForTransactionReceipt({ hash: expiring.transactionHash });
    assert.equal((await status(expiring.operationId)).status, "held");
    await client.request({ method: "evm_increaseTime", params: [3600] });
    await client.request({ method: "evm_mine", params: [] });
    // Past the deadline it can no longer pay, and the status says so before
    // anyone closes it on chain.
    const unclosed = await status(expiring.operationId);
    assert.equal(unclosed.status, "held-expired-unclosed");
    assert.equal(unclosed.settlementTransactionHash, null);
    await send(admin, A.vault, "GuardianVault", "closeExpiredHold", [
      (await verify(expiring.transactionHash)).requestHash,
    ]);
    assert.equal((await status(expiring.operationId)).status, "held-expired");

    // The waiting client stops at each of these, instead of polling to timeout.
    const started = Date.now();
    await agentOf(A).waitForPayment(expiring.operationId, {
      timeoutMs: 20_000,
      intervalMs: 50,
    });
    assert.ok(Date.now() - started < 5_000);
  },
);
