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
import {
  issueCredential,
  revokeCredential,
  rotateCredential,
} from "../../web/server/agents/credentials.mjs";
import * as v1 from "../../web/server/agents/v1.mjs";
import {
  getCloudflarePayment,
  postCloudflarePayment,
} from "../../web/server/payments/cloudflare-owner-route.mjs";
import { d1OwnerDatabase } from "../../web/server/owner-state.mjs";
import { readPaymentReceipt } from "../../web/server/verification/payment-receipt.mjs";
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

// Phase 5 exit, locally: an agent with a scoped credential can use every v1
// capability for its own vault and nothing else, and cannot exceed its
// on-chain mandate or its credential.
const origin = "https://guardian.example";
const issuerKey = `0x${"09".repeat(32)}`;
const relayerKey = `0x${"07".repeat(32)}`;
const relayerToken = "r".repeat(48);
const jobsToken = "j".repeat(48);

test(
  "agent API v1: scoped credentials, own-vault payments, status, receipts and proposals; nothing beyond the mandate",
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
      GUARDIAN_RELAYER_GAS_LIMIT: "400000",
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
      if (path === "/api/v1/agent/pending-signatures")
        return v1.pendingSignatures(context);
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
    const raw = (path, token, { method = "GET", body } = {}) =>
      fetcher(`${origin}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const rejectsWith = (promise, status, code) =>
      assert.rejects(
        promise,
        (e) => e.status === status && (!code || e.code === code),
        `${status} ${code || ""}`,
      );

    // 1. Each agent pays from its own vault, reads the status and the receipt.
    const paidA = await agentOf(A).requestPayment({
      operationId: randomUUID(),
      payeeId: A.payeeId,
      proposedRecipient: payout.address,
      amount: "0.00000000000005",
      purpose: "Invoice A-1",
      invoiceReference: "Invoice A-1",
    });
    assert.equal(paidA.status, "submitted", JSON.stringify(paidA));
    await client.waitForTransactionReceipt({ hash: paidA.transactionHash });
    const statusA = await agentOf(A).waitForPayment(paidA.operationId, {
      intervalMs: 50,
    });
    assert.equal(statusA.status, "confirmed-executed", JSON.stringify(statusA));
    // The same invoice under a new operationId is refused and names the paid one.
    await assert.rejects(
      agentOf(A).requestPayment({
        operationId: randomUUID(),
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000005",
        purpose: "Invoice A-1 again",
        invoiceReference: " invoice  a-1 ",
      }),
      (e) =>
        e.status === 409 &&
        e.code === "DUPLICATE_INVOICE" &&
        e.details.existingOperationId === paidA.operationId &&
        e.details.existingStatus === "confirmed-executed",
    );
    const receiptA = await agentOf(A).receipt(paidA.transactionHash);
    assert.equal(receiptA.decision, "PaymentExecuted");
    assert.equal(getAddress(receiptA.transaction.to), A.vault);
    const paidB = await agentOf(B).requestPayment({
      operationId: randomUUID(),
      payeeId: B.payeeId,
      proposedRecipient: payout.address,
      amount: "0.00000000000004",
      purpose: "Invoice B-1",
      invoiceReference: "Invoice B-1",
    });
    await client.waitForTransactionReceipt({ hash: paidB.transactionHash });
    assert.equal(
      (await agentOf(B).waitForPayment(paidB.operationId, { intervalMs: 50 }))
        .status,
      "confirmed-executed",
    );
    const versioned = await raw(
      `/api/v1/agent/payments/${paidA.operationId}`,
      A.credential,
    );
    assert.equal(versioned.headers.get("Guardian-Api-Version"), "1");

    // 1b. The owner prepares a payment in the owner console; the agent finds
    //     it without any copying, checks it and confirms it with its own key.
    const ownerPrepared = randomUUID();
    const prepared = await postCloudflarePayment(
      new Request(`${origin}/api/owner/payment-operations`, {
        method: "POST",
        headers: {
          host: new URL(origin).host,
          origin,
          cookie: `guardian_session=${A.token}`,
          "x-guardian-vault": A.vault,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          operationId: ownerPrepared,
          payeeId: A.payeeId,
          proposedRecipient: payout.address,
          amount: "0.00000000000002",
          purpose: "Owner-prepared invoice A-2",
          invoiceReference: "Owner invoice A-2",
        }),
      }),
      { db: d1OwnerDatabase(db), env: appEnv },
      config,
    );
    assert.equal(
      prepared.status,
      202,
      JSON.stringify(await prepared.clone().json()),
    );
    const { requests } = await agentOf(A).pendingSignatures();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].operationId, ownerPrepared);
    assert.deepEqual(requests[0].payment, {
      payeeId: A.payeeId,
      proposedRecipient: payout.address,
      amount: "0.00000000000002",
      purpose: "Owner-prepared invoice A-2",
      invoiceReference: "Owner invoice A-2",
    });
    assert.ok(Date.parse(requests[0].expiresAt) > Date.now());
    // Expired entries must not consume the limit before live requests are selected.
    for (let i = 0; i < 21; i++) {
      await db
        .prepare(
          `INSERT INTO payment_operations
        (operation_id, owner_address, payload_hash, status, created_at, updated_at, chain_id, vault_address, agent_id, intent_json)
        SELECT ?, owner_address, payload_hash, status, 0, 0, chain_id, vault_address, agent_id, json_set(intent_json, '$.deadline', '1')
        FROM payment_operations WHERE operation_id=?`,
        )
        .bind(randomUUID(), ownerPrepared)
        .run();
    }
    assert.deepEqual(
      (await agentOf(A).pendingSignatures()).requests.map((r) => r.operationId),
      [ownerPrepared],
    );
    await db
      .prepare(
        "DELETE FROM payment_operations WHERE created_at=0 AND vault_address=?",
      )
      .bind(A.vault.toLowerCase())
      .run();
    assert.deepEqual(
      (await agentOf(B).pendingSignatures()).requests,
      [],
      "another tenant's agent sees nothing",
    );
    const healthyRelayer = appEnv.GUARDIAN_RELAYER;
    appEnv.GUARDIAN_RELAYER = {
      fetch: async () => Response.json({ error: "down" }, { status: 503 }),
    };
    await rejectsWith(agentOf(A).confirmPendingSignature(ownerPrepared), 503);
    assert.equal(
      (await agentOf(A).paymentStatus(ownerPrepared)).status,
      "signed",
    );
    appEnv.GUARDIAN_RELAYER = healthyRelayer;
    const confirmed = await agentOf(A).confirmPendingSignature(ownerPrepared);
    assert.equal(confirmed.status, "submitted", JSON.stringify(confirmed));
    await client.waitForTransactionReceipt({ hash: confirmed.transactionHash });
    assert.equal(
      (await agentOf(A).waitForPayment(ownerPrepared, { intervalMs: 50 }))
        .status,
      "confirmed-executed",
    );
    assert.deepEqual((await agentOf(A).pendingSignatures()).requests, []);
    assert.equal(
      (await agentOf(A).confirmPendingSignature(ownerPrepared)).status,
      "confirmed-executed",
      "confirming again returns the status and never pays twice",
    );

    // 1c. The owner prepares a payment and the agent never signs it. After
    //     the intent deadline it ends as expired-unsigned for the agent and
    //     the owner, nothing is sent, and a new payment for the same invoice
    //     still works.
    const ownerState = { db: d1OwnerDatabase(db), env: appEnv };
    const ownerRequest = (method, { body, query = "" } = {}) =>
      new Request(`${origin}/api/owner/payment-operations${query}`, {
        method,
        headers: {
          host: new URL(origin).host,
          origin,
          cookie: `guardian_session=${A.token}`,
          "x-guardian-vault": A.vault,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const invoiceA3 = {
      payeeId: A.payeeId,
      proposedRecipient: payout.address,
      amount: "0.00000000000002",
      purpose: "Owner-prepared invoice A-3",
      // One invoice: each attempt below ends without paying, which frees it.
      invoiceReference: "Owner invoice A-3",
    };
    const ownerPrepare = (operationId) =>
      postCloudflarePayment(
        ownerRequest("POST", { body: { operationId, ...invoiceA3 } }),
        ownerState,
        config,
      );
    // A signed request that never reserved a transaction expires by chain
    // time and cannot be retried as a fresh payment under the same ID.
    const signedExpired = randomUUID();
    assert.equal((await ownerPrepare(signedExpired)).status, 202);
    appEnv.GUARDIAN_RELAYER = {
      fetch: async () => Response.json({ error: "down" }, { status: 503 }),
    };
    await rejectsWith(agentOf(A).confirmPendingSignature(signedExpired), 503);
    appEnv.GUARDIAN_RELAYER = healthyRelayer;
    await client.request({ method: "evm_increaseTime", params: [720] });
    await client.request({ method: "anvil_mine", params: ["0x1"] });
    assert.equal(
      (await agentOf(A).paymentStatus(signedExpired)).status,
      "expired-signed",
    );
    assert.equal(
      (await agentOf(A).confirmPendingSignature(signedExpired)).status,
      "expired-signed",
    );
    const ownerStatusOf = async (operationId) =>
      (
        await getCloudflarePayment(
          ownerRequest("GET", { query: `?operationId=${operationId}` }),
          ownerState,
          config,
        )
      ).json();
    const unsigned = randomUUID();
    const unsignedPrepared = await ownerPrepare(unsigned);
    assert.equal(unsignedPrepared.status, 202);
    const unsignedIntent = await unsignedPrepared.json();
    assert.equal(unsignedIntent.status, "awaiting-agent-signature");
    assert.equal((await agentOf(A).pendingSignatures()).requests.length, 1);
    const balanceBeforeExpiry = await client.getBalance({
      address: payout.address,
    });
    await client.request({ method: "evm_increaseTime", params: [600 + 120] });
    await client.request({ method: "anvil_mine", params: ["0x1"] });
    assert.deepEqual(
      (await agentOf(A).pendingSignatures()).requests,
      [],
      "an expired payment is no longer offered for signing",
    );
    assert.equal(
      (await agentOf(A).paymentStatus(unsigned)).status,
      "expired-unsigned",
    );
    const ownerView = await ownerStatusOf(unsigned);
    assert.equal(
      ownerView.status,
      "expired-unsigned",
      JSON.stringify(ownerView),
    );
    assert.equal(ownerView.transactionHash, null, "nothing was sent");
    assert.equal(
      (await agentOf(A).confirmPendingSignature(unsigned)).status,
      "expired-unsigned",
      "confirming reports the end instead of waiting",
    );
    const resubmitted = await ownerPrepare(unsigned);
    assert.equal(resubmitted.status, 200);
    assert.equal(
      (await resubmitted.json()).status,
      "expired-unsigned",
      "the same operation ID never offers the old intent again",
    );
    const lateSignature = await raw(
      "/api/v1/agent/payment-signatures",
      A.credential,
      {
        method: "POST",
        body: {
          requestHash: unsignedIntent.requestHash,
          signature: `0x${"11".repeat(64)}1b`,
        },
      },
    );
    assert.equal(lateSignature.status, 404, "a late signature is refused");
    const fresh = randomUUID();
    assert.equal((await ownerPrepare(fresh)).status, 202);
    const freshConfirmed = await agentOf(A).confirmPendingSignature(fresh);
    assert.equal(
      freshConfirmed.status,
      "submitted",
      JSON.stringify(freshConfirmed),
    );
    await client.waitForTransactionReceipt({
      hash: freshConfirmed.transactionHash,
    });
    assert.equal(
      (await agentOf(A).waitForPayment(fresh, { intervalMs: 50 })).status,
      "confirmed-executed",
    );
    assert.equal(
      (await client.getBalance({ address: payout.address })) -
        balanceBeforeExpiry,
      20_000n,
      "only the new payment paid",
    );
    assert.equal((await ownerStatusOf(unsigned)).status, "expired-unsigned");

    // 2. Nothing of another tenant: status, receipt, payment, signatures.
    await rejectsWith(
      agentOf(B).paymentStatus(paidA.operationId),
      404,
      "not_found",
    );
    await rejectsWith(
      agentOf(B).receipt(paidA.transactionHash),
      404,
      "not_found",
    );
    await rejectsWith(
      agentOf(A, { vault: B.vault }).requestPayment({
        operationId: randomUUID(),
        payeeId: B.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000001",
        purpose: "cross",
        invoiceReference: "cross",
      }),
      403,
      "wrong_vault",
    );
    // B's credential with A's key: the request signature is not the credential's agent.
    await rejectsWith(
      agentOf(B, { account: A.agent }).requestPayment({
        operationId: randomUUID(),
        payeeId: B.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000001",
        purpose: "cross",
        invoiceReference: "cross",
      }),
      403,
    );
    // B prepares; A's credential cannot sign B's waiting payment.
    const waitingB = await raw("/api/v1/agent/payment-requests", B.credential, {
      method: "POST",
      body: await (async () => {
        const operationId = randomUUID();
        const issuedAt = Math.floor(Date.now() / 1000);
        const proposal = {
          operationId,
          payeeId: B.payeeId,
          proposedRecipient: payout.address,
          amount: "0.00000000000001",
          purpose: "waiting",
          invoiceReference: "waiting",
        };
        const { agentRequestMessage } =
          await import("guardian-agent-mcp/request-message");
        return {
          vault: B.vault,
          ...proposal,
          issuedAt,
          signature: await B.agent.signMessage({
            message: agentRequestMessage({
              ...proposal,
              chainId: 31337,
              vault: B.vault,
              issuedAt,
            }),
          }),
        };
      })(),
    });
    assert.equal(waitingB.status, 202);
    const waiting = await waitingB.json();
    const crossSign = await raw(
      "/api/v1/agent/payment-signatures",
      A.credential,
      {
        method: "POST",
        body: {
          requestHash: waiting.requestHash,
          signature: `0x${"11".repeat(64)}1b`,
        },
      },
    );
    assert.equal(crossSign.status, 404);

    // 3. Credentials: missing, wrong, scope, revoked, rotated.
    const badSignature = await raw(
      "/api/v1/agent/payment-requests",
      A.credential,
      {
        method: "POST",
        body: {
          vault: A.vault,
          operationId: randomUUID(),
          payeeId: A.payeeId,
          proposedRecipient: payout.address,
          amount: "0.00000000000001",
          purpose: "bad signature",
          issuedAt: Math.floor(Date.now() / 1000),
          signature: `0x${"00".repeat(65)}`,
        },
      },
    );
    assert.equal(badSignature.status, 401);
    assert.equal((await badSignature.json()).code, "signature_invalid");
    assert.equal(
      (await raw(`/api/v1/agent/payments/${paidA.operationId}`, null)).status,
      401,
    );
    assert.equal(
      (
        await raw(
          `/api/v1/agent/payments/${paidA.operationId}`,
          `gak_${"Z".repeat(43)}`,
        )
      ).status,
      401,
    );
    const statusOnly = await credentialFor(A, ["status"]);
    await rejectsWith(
      agentOf(A, { credential: statusOnly }).requestPayment({
        operationId: randomUUID(),
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000001",
        purpose: "no scope",
        invoiceReference: "no scope",
      }),
      403,
      "scope_missing",
    );
    await rejectsWith(
      agentOf(A, { credential: statusOnly }).prepareProposal({
        documentText: "x",
        supplierDisplayId: "y",
      }),
      403,
      "scope_missing",
    );
    assert.equal(
      (
        await agentOf(A, { credential: statusOnly }).paymentStatus(
          paidA.operationId,
        )
      ).status,
      "confirmed-executed",
    );
    const paymentsOnly = await credentialFor(B, ["payments"]);
    await rejectsWith(
      agentOf(B, { credential: paymentsOnly }).paymentStatus(paidB.operationId),
      403,
      "scope_missing",
    );
    const list = (
      await db
        .prepare(
          "SELECT credential_id FROM agent_credentials WHERE vault_address = ? AND scopes = 'status'",
        )
        .bind(A.vault.toLowerCase())
        .first()
    ).credential_id;
    await revokeCredential(db, {
      chainId: 31337,
      vault: A.vault,
      credentialId: list,
    });
    await rejectsWith(
      agentOf(A, { credential: statusOnly }).paymentStatus(paidA.operationId),
      401,
      "credential_invalid",
    );
    const rotateId = (
      await db
        .prepare(
          "SELECT credential_id FROM agent_credentials WHERE vault_address = ? AND scopes = 'payments'",
        )
        .bind(B.vault.toLowerCase())
        .first()
    ).credential_id;
    const rotated = await rotateCredential(db, {
      chainId: 31337,
      vault: B.vault,
      credentialId: rotateId,
    });
    await rejectsWith(
      agentOf(B, { credential: paymentsOnly }).paymentStatus(paidB.operationId),
      401,
    );
    await rejectsWith(
      agentOf(B, { credential: rotated.token }).paymentStatus(
        paidB.operationId,
      ),
      403,
      "scope_missing",
    );

    // 4. Nothing beyond the vault's policy: an over-cap payment moves no funds.
    const before = await client.getBalance({ address: payout.address });
    const over = await agentOf(A)
      .requestPayment({
        operationId: randomUUID(),
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.0000000000002",
        purpose: "over the per-payment cap",
        invoiceReference: "over the per-payment cap",
      })
      .then(
        async (result) => {
          if (result.transactionHash)
            await client.waitForTransactionReceipt({
              hash: result.transactionHash,
            });
          return agentOf(A).waitForPayment(result.operationId, {
            intervalMs: 50,
          });
        },
        (error) => ({ refused: error.status }),
      );
    assert.ok(
      over.refused >= 400 || over.status === "confirmed-denied",
      `over-cap payment must be refused or denied: ${JSON.stringify(over)}`,
    );
    // Above the platform maximum: refused before anything is signed.
    await rejectsWith(
      agentOf(A).requestPayment({
        operationId: randomUUID(),
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.000000000002",
        purpose: "over the platform maximum",
        invoiceReference: "over the platform maximum",
      }),
      400,
    );
    // An unapproved recipient never pays.
    const wrongRecipient = await agentOf(A)
      .requestPayment({
        operationId: randomUUID(),
        payeeId: A.payeeId,
        proposedRecipient: alice.address,
        amount: "0.00000000000001",
        purpose: "not the approved payout",
        invoiceReference: "not the approved payout",
      })
      .then(
        async (result) => {
          if (result.transactionHash)
            await client.waitForTransactionReceipt({
              hash: result.transactionHash,
            });
          return agentOf(A).waitForPayment(result.operationId, {
            intervalMs: 50,
          });
        },
        (error) => ({ refused: error.status }),
      );
    assert.ok(
      wrongRecipient.refused >= 400 ||
        wrongRecipient.status === "confirmed-denied",
      JSON.stringify(wrongRecipient),
    );
    assert.equal(
      await client.getBalance({ address: payout.address }),
      before,
      "no funds moved",
    );

    // 5. Proposals: an agent sees only its own jobs, without the owner's data.
    const job = await agentOf(A).prepareProposal({
      documentText: "Invoice 7: 0.00000000000003 MEC",
      supplierDisplayId: "ACME",
    });
    assert.equal(job.status, "proposal-ready");
    assert.equal(job.proposal.purpose, "Invoice 7");
    assert.ok(
      !("owner" in job) && !("model" in job),
      "no owner or raw model output",
    );
    assert.equal((await agentOf(A).getProposal(job.jobId)).jobId, job.jobId);
    await rejectsWith(agentOf(B).getProposal(job.jobId), 404);
    // A job the owner created is not visible to the agent, even by operation ID.
    const ownerOperation = randomUUID();
    const ownerJob = await (
      await jobsBinding.fetch("https://jobs/jobs", {
        headers: { authorization: `Bearer ${jobsToken}` },
        body: JSON.stringify({
          action: "create",
          owner: A.owner.address,
          vault: A.vault,
          operationId: ownerOperation,
        }),
      })
    ).json();
    [...jobs.values()].find((j) => j.jobId === ownerJob.jobId).createdAt =
      Date.now() - 60_000;
    await rejectsWith(agentOf(A).getProposal(ownerJob.jobId), 404);
    await rejectsWith(
      agentOf(A).prepareProposal({
        operationId: ownerOperation,
        documentText: "x",
        supplierDisplayId: "y",
      }),
      409,
    );

    // 6. Service outage: the relayer is down for both tenants. Payments answer
    // 503 and nothing is sent; status reads still work. When it is back, each
    // agent retries its own operationId and each payment executes exactly once.
    const workingRelayer = appEnv.GUARDIAN_RELAYER;
    appEnv.GUARDIAN_RELAYER = {
      fetch: async () => Response.json({ error: "down" }, { status: 503 }),
    };
    const outage = {};
    for (const tenant of [A, B]) {
      outage[tenant.name] = randomUUID();
      await rejectsWith(
        agentOf(tenant).requestPayment({
          operationId: outage[tenant.name],
          payeeId: tenant.payeeId,
          proposedRecipient: payout.address,
          amount: "0.00000000000001",
          purpose: "during relayer outage",
          invoiceReference: "during relayer outage",
        }),
        503,
        "unavailable",
      );
    }
    assert.equal(
      (await agentOf(B).paymentStatus(paidB.operationId)).status,
      "confirmed-executed",
      "reads keep working during the outage",
    );
    for (const tenant of [A, B]) {
      const row = await db
        .prepare(
          "SELECT status, tx_hash, vault_address FROM payment_operations WHERE operation_id = ?",
        )
        .bind(outage[tenant.name])
        .first();
      assert.equal(row.status, "signed", "signed, not sent");
      assert.equal(row.tx_hash, null);
      assert.equal(row.vault_address, tenant.vault.toLowerCase());
    }
    appEnv.GUARDIAN_RELAYER = workingRelayer;
    for (const tenant of [A, B]) {
      const resumed = await agentOf(tenant).requestPayment({
        operationId: outage[tenant.name],
        payeeId: tenant.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000001",
        purpose: "during relayer outage",
        invoiceReference: "during relayer outage",
      });
      if (resumed.transactionHash)
        await client.waitForTransactionReceipt({
          hash: resumed.transactionHash,
        });
      const done = await agentOf(tenant).waitForPayment(outage[tenant.name], {
        intervalMs: 50,
      });
      assert.equal(done.status, "confirmed-executed", JSON.stringify(done));
      const sent = await db
        .prepare(
          "SELECT count(*) AS n FROM payment_operation_transactions WHERE operation_id = ?",
        )
        .bind(outage[tenant.name])
        .first()
        .catch(() => null);
      if (sent) assert.ok(sent.n <= 1, "one transaction per payment");
    }

    // 7. Revoking the mandate on chain stops the credential everywhere.
    await send(A.owner, set.passport, "AgentPassportRegistry", "revoke", [
      BigInt(A.agentId),
    ]);
    await rejectsWith(
      agentOf(A).paymentStatus(paidA.operationId),
      403,
      "mandate_inactive",
    );
    await rejectsWith(
      agentOf(A).receipt(paidA.transactionHash),
      403,
      "mandate_inactive",
    );
    await rejectsWith(
      agentOf(A).requestPayment({
        operationId: randomUUID(),
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000001",
        purpose: "after revoke",
        invoiceReference: "after revoke",
      }),
      403,
    );
    // B is unaffected.
    assert.equal(
      (await agentOf(B).paymentStatus(paidB.operationId)).status,
      "confirmed-executed",
    );
  },
);
