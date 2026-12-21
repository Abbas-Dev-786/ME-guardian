import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { register } from "node:module";
import test from "node:test";
import {
  decodeEventLog,
  getAddress,
  keccak256,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import relayerWorker from "../../web/cloudflare/payment-relayer-worker.mjs";
import { signOwnerClaim } from "../../web/server/identity/claim-signer.mjs";
import { d1OwnerDatabase } from "../../web/server/owner-state.mjs";
import {
  getCloudflarePayment,
  postCloudflarePayment,
} from "../../web/server/payments/cloudflare-owner-route.mjs";
import {
  SignatureRejected,
  submitAgentSignature,
} from "../../web/server/payments/agent-signature.mjs";
import { authorizeVaultAccess } from "../../web/server/vaults/access.mjs";
import { cancelStuckRelays } from "../../web/server/payments/relayer-cancel.mjs";
import { handleAgentPaymentRequest } from "../../web/server/payments/agent-request.mjs";
import { requestPayment } from "../../web/shared/agent-client.mjs";
import { agentRequestMessage } from "../../web/shared/agent-request.mjs";
import { issueCredential } from "../../web/server/agents/credentials.mjs";
import * as agentV1 from "../../web/server/agents/v1.mjs";
import { selectAgent } from "../../web/server/vaults/agents.mjs";
import {
  MandateConflict,
  activeOf,
  requireEnrollmentAllowed,
} from "../../web/server/vaults/mandates.mjs";
import { mandatesForAccess } from "../../web/server/payments/cloudflare-owner-route.mjs";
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

const origin = "https://guardian.example";
const issuerKey = `0x${"09".repeat(32)}`;
const relayerKey = `0x${"07".repeat(32)}`;
const relayerToken = "r".repeat(48);
const reasonName = {
  1: "VAULT_FROZEN",
  2: "MANDATE_REVOKED",
  12: "PER_TRANSACTION_CAP",
};

function intentFrom(message) {
  const intent = { ...message };
  for (const key of [
    "agentId",
    "payeeVersion",
    "amount",
    "nonce",
    "deadline",
    "policyVersion",
  ])
    intent[key] = BigInt(intent[key]);
  return intent;
}

test(
  "two tenants with user-managed agents: pay, deny, freeze, conflict, revoke, replace, retry, recover",
  { timeout: 300000 },
  async (t) => {
    const anvil = await startAnvil(t, { args: ["--base-fee", "1"] });
    const { client } = anvil;
    const [admin, alice, bob, mallory] = ["1", "2", "3", "4"].map(account);
    const agentA = account("5");
    const agentB = account("6");
    const agentA2 = account("a");
    const agentA3 = account("b");
    const payout = account("8");
    const relayer = privateKeyToAccount(relayerKey);
    await fund(client, [admin, alice, bob, mallory, relayer]);
    const set = await deployRegistrySet(anvil, admin);
    const issuerId = keccak256(
      stringToHex("Guardian Phase 1 testnet attester"),
    );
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
      [issuerId, issuer.address],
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
    const appEnv = {
      GUARDIAN_IDENTITY_DB: db,
      GUARDIAN_PLATFORM_JSON: platformJson,
      GUARDIAN_PAYMENT_MAX_BASE_UNITS: "1000000",
      GUARDIAN_RELAYER_SERVICE_TOKEN: relayerToken,
      GUARDIAN_RELAYER: {
        fetch: (url, init) =>
          relayerWorker.fetch(new Request(url, init), relayerEnv),
      },
    };
    const state = () => ({ db: d1OwnerDatabase(db), env: appEnv });
    const config = {
      origin,
      rpcUrl: anvil.url,
      chainId: 31337,
      confirmations: 1,
    };

    // Two tenants, each with a vault, a supplier and an agent of its own.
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
      tenants[name] = { owner, agent, vault, payeeId, token };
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
    // Enrolls through the registry the way the app's prepared transaction does.
    async function enroll(tenant, signer, replaces = 0n) {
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
          signer.address,
          latest.timestamp + 86400n,
          replaces,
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
    const request = (
      tenant,
      { body, write = true, vault = tenant.vault } = {},
    ) =>
      new Request(`${origin}/api/owner/payment-operations`, {
        method: body ? "POST" : "GET",
        headers: {
          host: new URL(origin).host,
          origin,
          cookie: `guardian_session=${tenant.token}`,
          "x-guardian-vault": vault,
          "content-type": "application/json",
          ...(write ? {} : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    const access = (tenant) =>
      authorizeVaultAccess({
        request: request(tenant),
        state: { env: appEnv },
        config,
        client,
        discoverInterval: 0,
        vault: tenant.vault,
      });
    async function prepare(tenant, amount, operationId = randomUUID()) {
      const response = await postCloudflarePayment(
        request(tenant, {
          body: {
            operationId,
            payeeId: tenant.payeeId,
            proposedRecipient: payout.address,
            amount,
            purpose: "Phase 3 test payment",
            invoiceReference: `INV-${operationId}`,
          },
        }),
        state(),
        { ...config },
      );
      return {
        operationId,
        status: response.status,
        body: await response.json(),
      };
    }
    const sign = (signer, typedData) =>
      signer.signTypedData({
        ...typedData,
        message: intentFrom(typedData.message),
      });
    async function statusOf(tenant, operationId) {
      const response = await getCloudflarePayment(
        new Request(
          `${origin}/api/owner/payment-operations?operationId=${operationId}`,
          {
            headers: {
              host: new URL(origin).host,
              cookie: `guardian_session=${tenant.token}`,
              "x-guardian-vault": tenant.vault,
            },
          },
        ),
        state(),
        config,
      );
      return response.json();
    }
    async function decisionOf(hash) {
      const receipt = await client.getTransactionReceipt({ hash });
      for (const log of receipt.logs) {
        try {
          const e = decodeEventLog({
            abi: set.artifacts.GuardianVault.abi,
            ...log,
          });
          if (e.eventName === "PaymentExecuted") return "executed";
          if (e.eventName === "PaymentDenied")
            return (
              reasonName[Number(e.args.reasonCode ?? e.args.reason)] ||
              `denied-${e.args.reasonCode ?? e.args.reason}`
            );
        } catch {
          // Not a vault event.
        }
      }
      return "none";
    }
    const { alice: A, bob: B } = tenants;
    // The shared relayer keeps one unconfirmed transaction at a time, so read the
    // status of each relayed payment (as the owner page does) before the next.
    let p2;
    async function submit(tenant, prepared, signer) {
      const result = await submitAgentSignature({
        env: appEnv,
        config,
        client,
        input: {
          requestHash: prepared.body.requestHash,
          signature: await sign(signer, prepared.body.typedData),
        },
      });
      await client.waitForTransactionReceipt({ hash: result.transactionHash });
      // Alice's second payment is deliberately not polled: the next tenant's
      // relay must settle it rather than wait for it.
      if (prepared !== p2) await statusOf(tenant, prepared.operationId);
      return result;
    }

    // Enroll one agent per vault, through the one-active rule.
    for (const tenant of [A, B]) {
      const before = await mandatesForAccess(db, config, await access(tenant));
      requireEnrollmentAllowed(before.mandates, null);
      tenant.agentId = await enroll(tenant, tenant.agent);
      await selectAgent(db, 31337, tenant.vault, {
        agentId: tenant.agentId,
        signer: tenant.agent.address,
        enrolledBlock: 1,
      });
    }

    // 1. A payment: the app prepares, the tenant's own agent signs, the shared relayer submits.
    const p1 = await prepare(A, "0.00000000000005");
    assert.equal(p1.status, 202, JSON.stringify(p1.body));
    assert.equal(p1.body.status, "awaiting-agent-signature");
    assert.equal(p1.body.typedData.domain.verifyingContract, A.vault);
    // The malleable form of the same signature (s -> n - s, v flipped) recovers
    // to the same key off chain, but the vault rejects it, so Guardian does too.
    const good = await sign(A.agent, p1.body.typedData);
    const n =
      0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const high = (n - BigInt(`0x${good.slice(66, 130)}`))
      .toString(16)
      .padStart(64, "0");
    const flipped = good.slice(130) === "1b" ? "1c" : "1b";
    const malleable = `${good.slice(0, 66)}${high}${flipped}`;
    await assert.rejects(
      submitAgentSignature({
        env: appEnv,
        config,
        client,
        input: { requestHash: p1.body.requestHash, signature: malleable },
      }),
      (e) => e instanceof SignatureRejected && /canonical/.test(e.message),
    );
    const s1 = await submit(A, p1, A.agent);
    assert.equal(s1.status, "submitted");
    assert.equal(await decisionOf(s1.transactionHash), "executed");
    assert.equal(
      (await statusOf(A, p1.operationId)).status,
      "confirmed-executed",
    );

    // 2. Retry with the same operation ID returns the same operation, not a new payment.
    const retry = await prepare(A, "0.00000000000005", p1.operationId);
    assert.equal(retry.body.transactionHash, s1.transactionHash);

    // 3. Isolation: Bob's agent cannot sign for Alice's payment, Alice's agent
    // signature does not work against Bob's vault, and on chain the vault refuses it.
    p2 = await prepare(A, "0.00000000000001");
    await assert.rejects(
      submitAgentSignature({
        env: appEnv,
        config,
        client,
        input: {
          requestHash: p2.body.requestHash,
          signature: await sign(B.agent, p2.body.typedData),
        },
      }),
      (e) => e instanceof SignatureRejected && e.status === 403,
    );
    const crossTyped = {
      ...p2.body.typedData,
      domain: { ...p2.body.typedData.domain, verifyingContract: B.vault },
    };
    const crossSignature = await sign(A.agent, crossTyped);
    await assert.rejects(
      set.wallet(mallory).writeContract({
        address: B.vault,
        abi: set.artifacts.GuardianVault.abi,
        functionName: "requestPayment",
        args: [intentFrom(crossTyped.message), crossSignature],
      }),
      /InvalidRequest/,
    );
    // Bob cannot read Alice's operation.
    const foreign = await getCloudflarePayment(
      new Request(
        `${origin}/api/owner/payment-operations?operationId=${p1.operationId}`,
        {
          headers: {
            host: new URL(origin).host,
            cookie: `guardian_session=${B.token}`,
            "x-guardian-vault": B.vault,
          },
        },
      ),
      state(),
      config,
    );
    assert.equal(foreign.status, 404);
    // p2 completes normally with Alice's agent.
    const s2 = await submit(A, p2, A.agent);
    assert.equal(await decisionOf(s2.transactionHash), "executed");
    await assert.rejects(
      submitAgentSignature({
        env: appEnv,
        config,
        client,
        input: {
          requestHash: p2.body.requestHash,
          signature: await sign(A.agent, p2.body.typedData),
        },
      }),
      (e) => e instanceof SignatureRejected && e.status === 404,
      "a used signature cannot be submitted again",
    );

    // 4. Denial: above the vault's per-transaction cap, on chain.
    const p3 = await prepare(B, "0.0000000000002");
    const s3 = await submit(B, p3, B.agent);
    assert.equal(await decisionOf(s3.transactionHash), "PER_TRANSACTION_CAP");
    assert.equal(
      (await statusOf(B, p3.operationId)).status,
      "confirmed-denied",
    );
    const settledByOthers = await db
      .prepare("SELECT status FROM payment_operations WHERE operation_id=?")
      .bind(p2.operationId)
      .first();
    assert.equal(
      settledByOthers.status,
      "confirmed-executed",
      "Bob's relay settled Alice's mined payment",
    );

    // 5. Freeze: an intent prepared before the freeze is denied after it.
    const p4 = await prepare(B, "0.00000000000001");
    await send(B.owner, B.vault, "GuardianVault", "setFrozen", [true]);
    const s4 = await submit(B, p4, B.agent);
    assert.equal(await decisionOf(s4.transactionHash), "VAULT_FROZEN");
    const frozen = await prepare(B, "0.00000000000001");
    assert.equal(frozen.status, 400, "a frozen vault prepares no new payments");
    // Recovery works while frozen.
    const bobBefore = await client.getBalance({ address: B.owner.address });
    await send(B.owner, B.vault, "GuardianVault", "recover", [
      B.owner.address,
      1000n,
    ]);
    assert.ok(
      (await client.getBalance({ address: B.owner.address })) >
        bobBefore - 10n ** 16n,
    );
    await send(B.owner, B.vault, "GuardianVault", "setFrozen", [false]);

    // 6. A second mandate enrolled directly, outside the app: both are listed,
    // and the app stops preparing and accepting signatures until one is revoked.
    const pending = await prepare(A, "0.00000000000001");
    const extra = await enroll(A, agentA2);
    const listed = await mandatesForAccess(db, config, await access(A));
    assert.deepEqual(
      activeOf(listed.mandates)
        .map((m) => m.agentId)
        .sort(),
      [A.agentId, extra].sort(),
    );
    const blocked = await prepare(A, "0.00000000000001");
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.activeMandates.length, 2);
    await assert.rejects(
      submitAgentSignature({
        env: appEnv,
        config,
        client,
        input: {
          requestHash: pending.body.requestHash,
          signature: await sign(A.agent, pending.body.typedData),
        },
      }),
      (e) => e instanceof SignatureRejected && e.status === 409,
    );
    assert.throws(
      () => requireEnrollmentAllowed(listed.mandates, null),
      MandateConflict,
    );
    // Bob is unaffected by Alice's extra mandate.
    const bobOk = await prepare(B, "0.00000000000001");
    assert.equal(bobOk.status, 202);
    // The extra mandate is revoked; signing resumes.
    await send(A.owner, set.passport, "AgentPassportRegistry", "revoke", [
      BigInt(extra),
    ]);
    const resumed = await submit(A, pending, A.agent);
    assert.equal(await decisionOf(resumed.transactionHash), "executed");

    // 7. Replace: the new mandate revokes the old one in the same transaction, and
    // an intent the old agent already signed is denied.
    const old = await prepare(A, "0.00000000000001");
    const oldSignature = await sign(A.agent, old.body.typedData);
    const before = await mandatesForAccess(db, config, await access(A));
    requireEnrollmentAllowed(before.mandates, A.agentId);
    const replacement = await enroll(A, agentA3, BigInt(A.agentId));
    const after = await mandatesForAccess(db, config, await access(A));
    assert.deepEqual(
      activeOf(after.mandates).map((m) => m.agentId),
      [replacement],
    );
    assert.equal(
      after.mandates.find((m) => m.agentId === A.agentId).revoked,
      true,
    );
    const direct = await send(
      mallory,
      A.vault,
      "GuardianVault",
      "requestPayment",
      [intentFrom(old.body.typedData.message), oldSignature],
    );
    assert.equal(await decisionOf(direct.transactionHash), "MANDATE_REVOKED");
    // Revocation does not touch owner recovery.
    await send(A.owner, A.vault, "GuardianVault", "recover", [
      A.owner.address,
      1000n,
    ]);

    // 8. Agent and relayer keys cannot change vault policy.
    for (const signer of [A.agent, relayer, agentA3]) {
      await fund(client, [signer]);
      for (const [fn, args] of [
        ["setSpendingCaps", [1n, 1n]],
        ["setFrozen", [true]],
        ["recover", [signer.address, 1n]],
        [
          "approvePayee",
          [
            keccak256(toHex(1n)),
            signer.address,
            keccak256(toHex(2n)),
            0n,
            2n ** 40n,
          ],
        ],
      ])
        await assert.rejects(
          set.wallet(signer).writeContract({
            address: A.vault,
            abi: set.artifacts.GuardianVault.abi,
            functionName: fn,
            args,
          }),
          /Unauthorized/,
          `${fn} must be owner-only`,
        );
    }

    // 10. A relayed payment that never gets mined is cancelled after its
    // deadline + 120 s, which frees the shared relayer for every tenant.
    await client.request({ method: "evm_setAutomine", params: [false] });
    const stuck = await prepare(B, "0.00000000000001");
    const stuckRelay = await submitAgentSignature({
      env: appEnv,
      config,
      client,
      input: {
        requestHash: stuck.body.requestHash,
        signature: await sign(B.agent, stuck.body.typedData),
      },
    });
    await client.request({
      method: "anvil_dropTransaction",
      params: [stuckRelay.transactionHash],
    });
    await client.request({ method: "evm_setAutomine", params: [true] });
    const early = await cancelStuckRelays(relayerEnv, { client });
    assert.deepEqual(
      early.cancelled,
      [],
      "nothing is cancelled before the deadline",
    );
    await client.request({ method: "evm_increaseTime", params: [600 + 121] });
    await client.request({ method: "anvil_mine", params: ["0x1"] });
    const first = await cancelStuckRelays(relayerEnv, { client });
    assert.equal(first.cancelled.length, 1);
    assert.equal(first.cancelled[0].operationId, stuck.operationId);
    const cancelReceipt = await client.waitForTransactionReceipt({
      hash: first.cancelled[0].cancellation,
    });
    assert.equal(cancelReceipt.status, "success");
    assert.equal(
      getAddress(cancelReceipt.to),
      relayer.address,
      "a 0-value transfer to the relayer itself",
    );
    const second = await cancelStuckRelays(relayerEnv, { client });
    assert.deepEqual(second.settled, [
      { operationId: stuck.operationId, status: "cancelled" },
    ]);
    assert.equal((await statusOf(B, stuck.operationId)).status, "cancelled");
    assert.deepEqual(
      (await cancelStuckRelays(relayerEnv, { client })).cancelled,
      [],
      "cancelled once",
    );
    // The nonce is free again: Alice pays normally.
    // The app selects the replacement agent when its enrollment is activated.
    await selectAgent(db, 31337, A.vault, {
      agentId: replacement,
      signer: agentA3.address,
      enrolledBlock: 1,
    });
    const after1 = await prepare(A, "0.00000000000001");
    assert.equal(after1.status, 202, JSON.stringify(after1.body));
    const afterRelay = await submit(A, after1, agentA3);
    assert.equal(await decisionOf(afterRelay.transactionHash), "executed");

    // 11. The agent asks for the payment itself, with the agent client helper
    // and an agent credential (API v1).
    const { token: credentialB } = await issueCredential(db, {
      chainId: 31337,
      vault: B.vault,
      owner: B.owner.address,
      agentId: B.agentId,
      signer: B.agent.address,
      scopes: ["payments", "status"],
      days: 1,
      mandateExpiresAt: Date.now() + 3_600_000,
    });
    const agentFetch = async (url, init) => {
      const context = {
        request: new Request(url, init),
        env: appEnv,
        config,
        client,
      };
      if (url.endsWith("/api/v1/agent/payment-requests"))
        return agentV1.paymentRequest(context);
      if (url.endsWith("/api/v1/agent/payment-signatures"))
        return agentV1.paymentSignature(context);
      throw new Error(`Unexpected agent API call ${url}`);
    };
    const agentProposal = (amount, operationId = randomUUID()) => ({
      operationId,
      payeeId: B.payeeId,
      proposedRecipient: payout.address,
      amount,
      purpose: "Agent-initiated test payment",
      invoiceReference: `INV-${operationId}`,
    });
    const viaAgent = await requestPayment({
      baseUrl: origin,
      chainId: 31337,
      vault: B.vault,
      credential: credentialB,
      account: B.agent,
      proposal: agentProposal("0.00000000000001"),
      fetcher: agentFetch,
    });
    assert.equal(viaAgent.status, "submitted", JSON.stringify(viaAgent));
    await client.waitForTransactionReceipt({ hash: viaAgent.transactionHash });
    assert.equal(await decisionOf(viaAgent.transactionHash), "executed");
    await statusOf(B, viaAgent.operationId);
    // Another key, even an enrolled agent of another vault, is refused.
    await assert.rejects(
      requestPayment({
        baseUrl: origin,
        chainId: 31337,
        vault: B.vault,
        credential: credentialB,
        account: A.agent,
        proposal: agentProposal("0.00000000000001"),
        fetcher: agentFetch,
      }),
      (e) => e.status === 403,
    );
    // A stale request is refused.
    await assert.rejects(
      requestPayment({
        baseUrl: origin,
        chainId: 31337,
        vault: B.vault,
        credential: credentialB,
        account: B.agent,
        proposal: agentProposal("0.00000000000001"),
        fetcher: agentFetch,
        now: () => Math.floor(Date.now() / 1000) - 600,
      }),
      (e) => e.status === 400,
    );
    // The signature covers every field: changing the amount after signing fails.
    const tampered = agentProposal("0.00000000000001");
    const tamperedAt = Math.floor(Date.now() / 1000);
    const tamperedSig = await B.agent.signMessage({
      message: agentRequestMessage({
        ...tampered,
        chainId: 31337,
        vault: B.vault,
        issuedAt: tamperedAt,
      }),
    });
    const tamperedResponse = await handleAgentPaymentRequest({
      env: appEnv,
      config,
      client,
      input: {
        vault: B.vault,
        ...tampered,
        amount: "0.00000000000009",
        issuedAt: tamperedAt,
        signature: tamperedSig,
      },
    }).catch((e) => e);
    assert.equal(
      tamperedResponse.status,
      403,
      "a signature over other fields recovers to another key",
    );
    // The platform stop switch blocks new payments and agent signatures.
    const waiting = await prepare(B, "0.00000000000001");
    await db
      .prepare(
        "UPDATE platform_control SET payments_paused = 1, reason = ?, updated_at = ? WHERE singleton = 1",
      )
      .bind("test", Date.now())
      .run();
    assert.equal((await prepare(B, "0.00000000000001")).status, 503);
    await assert.rejects(
      submitAgentSignature({
        env: appEnv,
        config,
        client,
        input: {
          requestHash: waiting.body.requestHash,
          signature: await sign(B.agent, waiting.body.typedData),
        },
      }),
      (e) => e.status === 503,
    );
    await db
      .prepare(
        "UPDATE platform_control SET payments_paused = 0, reason = NULL WHERE singleton = 1",
      )
      .run();
    const reopened = await submit(B, waiting, B.agent);
    assert.equal(await decisionOf(reopened.transactionHash), "executed");

    // 9. Receipts reconcile to the right tenant.
    const legacyDeployment = {
      chainId: 31337,
      identityRegistry: set.identity,
      passportRegistry: set.passport,
      vault: zeroAddress,
    };
    const env = { GUARDIAN_PLATFORM_JSON: platformJson };
    assert.equal(
      (
        await resolveDecisionDeployment(
          client,
          config,
          s1.transactionHash,
          legacyDeployment,
          env,
        )
      ).vault,
      A.vault,
    );
    assert.equal(
      (
        await resolveDecisionDeployment(
          client,
          config,
          s3.transactionHash,
          legacyDeployment,
          env,
        )
      ).vault,
      B.vault,
    );
    const rows = (
      await db
        .prepare(
          "SELECT operation_id, vault_address, agent_id FROM payment_operations WHERE tx_hash IS NOT NULL",
        )
        .all()
    ).results;
    for (const row of rows) {
      const tenant = row.vault_address === A.vault.toLowerCase() ? A : B;
      assert.equal(row.vault_address, tenant.vault.toLowerCase());
    }
    assert.ok(rows.some((r) => r.vault_address === A.vault.toLowerCase()));
    assert.ok(rows.some((r) => r.vault_address === B.vault.toLowerCase()));
  },
);
