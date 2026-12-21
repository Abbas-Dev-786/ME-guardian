import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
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

// The owner console (web/app/owner/vault-controls.jsx) has no server route
// that drafts held-payment transactions. It (1) reads the held request from
// GET /api/owner/vault?heldHash=..., (2) encodes approveHeld / declineHeld /
// finalizeHeld itself with viem and the shared vault ABI (queueTransaction),
// to the vault address from that response with value 0, and (3) sends it with
// eth_sendTransaction from the owner's browser wallet. This test drives the
// real GET route handler and the console's draft rules, then sends exactly the
// drafted transaction from the owner key.
const vaultAbi = JSON.parse(
  readFileSync(
    new URL("../../web/shared/abi/GuardianVault.json", import.meta.url),
    "utf8",
  ),
);
const origin = "https://guardian.example";
const issuerKey = `0x${"09".repeat(32)}`;
const relayerKey = `0x${"07".repeat(32)}`;
const relayerToken = "r".repeat(48);

// The console's prepare() rules for held-* actions, as written in
// vault-controls.jsx (checks against the loaded state, then queueTransaction).
const HELD_ACTIONS = {
  "held-approve": ["pending", "approveHeld"],
  "held-decline": ["pending", "declineHeld"],
  "held-finalize": ["approved", "finalizeHeld"],
};
function consoleDraft(state, action, heldHash) {
  if (!/^0x[0-9a-f]{64}$/i.test(heldHash.trim()))
    throw new Error("Enter the held request hash from its verifier link.");
  const held = state.heldPayment;
  if (!held || held.requestHash.toLowerCase() !== heldHash.trim().toLowerCase())
    throw new Error("Load the held request before choosing an action.");
  const [needed, functionName] = HELD_ACTIONS[action];
  if (held.status !== needed)
    throw new Error(
      `This request is ${held.status} and cannot use that action.`,
    );
  if (
    action === "held-approve" &&
    BigInt(state.source.timestamp) >= BigInt(held.intent.deadline)
  )
    throw new Error("This request has passed its deadline.");
  const data = encodeFunctionData({
    abi: vaultAbi,
    functionName,
    args: [heldHash.trim()],
  });
  const decoded = decodeFunctionData({ abi: vaultAbi, data });
  assert.equal(decoded.functionName, functionName);
  return { to: state.vault, data, value: 0n, chainId: state.chainId };
}

test(
  "owner console held actions: approve, finalize and decline through the app's owner handlers",
  { timeout: 300000 },
  async (t) => {
    const anvil = await startAnvil(t, { args: ["--base-fee", "1"] });
    const { client } = anvil;
    const [admin, alice, bob] = ["1", "2", "3"].map(account);
    const agentA = account("5");
    const agentB = account("6");
    const payout = account("8");
    const relayer = privateKeyToAccount(relayerKey);
    await fund(client, [admin, alice, bob, relayer, agentA, agentB]);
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
    const config = {
      origin,
      rpcUrl: anvil.url,
      chainId: 31337,
      confirmations: 1,
    };

    // The real owner route reads its configuration from the process
    // environment and its bindings from the (stubbed) Cloudflare context.
    const saved = { ...process.env };
    Object.assign(process.env, {
      GUARDIAN_RUNTIME: "cloudflare",
      GUARDIAN_PROFILE: "local",
      EXPECTED_EVM_CHAIN_ID: "31337",
      CONFIRMATIONS: "1",
      EVM_RPC_URL: anvil.url,
      GUARDIAN_ORIGIN: origin,
      ME_ID_NETWORK: "testnet",
      ME_ID_LAYER: "hub",
    });
    globalThis.__cloudflareEnv = appEnv;
    t.after(() => {
      for (const key of Object.keys(process.env))
        if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      delete globalThis.__cloudflareEnv;
    });
    const { GET: ownerVault } =
      await import("../../web/app/api/owner/vault/route.js");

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
        .find((e) => e?.eventName === "AgentRegistered").args.agentId;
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
      tenant.agentId = (await enroll(tenant)).toString();
      await selectAgent(db, 31337, tenant.vault, {
        agentId: tenant.agentId,
        signer: tenant.agent.address,
        enrolledBlock: 1,
      });
    }
    A.credential = (
      await issueCredential(db, {
        chainId: 31337,
        vault: A.vault,
        owner: A.owner.address,
        agentId: A.agentId,
        signer: A.agent.address,
        scopes: ["payments", "status", "proposals"],
        days: 1,
        mandateExpiresAt: Date.now() + 3_600_000,
      })
    ).token;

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
      throw new Error(`Unexpected ${path}`);
    };
    const agent = createGuardianAgent({
      baseUrl: origin,
      chainId: 31337,
      vault: A.vault,
      credential: A.credential,
      account: A.agent,
      fetcher,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 50)),
    });
    const status = (operationId) => agent.paymentStatus(operationId);
    await send(A.owner, A.vault, "GuardianVault", "setReviewThreshold", [1n]);
    const hold = async (purpose) => {
      const operationId = randomUUID();
      const request = await agent.requestPayment({
        operationId,
        payeeId: A.payeeId,
        proposedRecipient: payout.address,
        amount: "0.00000000000005",
        purpose,
        invoiceReference: `INV-${operationId}`,
      });
      await client.waitForTransactionReceipt({ hash: request.transactionHash });
      assert.equal((await status(operationId)).status, "held");
      const { requestHash } = await verify(request.transactionHash);
      return {
        operationId,
        requestHash,
        transactionHash: request.transactionHash,
      };
    };

    // The owner handler, called as the browser calls it.
    const ownerState = (
      tenant,
      heldHash,
      {
        cookie = `guardian_session=${tenant.token}`,
        host = "guardian.example",
        extra,
      } = {},
    ) =>
      ownerVault(
        new Request(
          `${origin}/api/owner/vault${heldHash ? `?heldHash=${heldHash}` : ""}`,
          {
            headers: {
              ...(cookie ? { cookie } : {}),
              host,
              "x-guardian-vault": tenant.vault,
              ...extra,
            },
          },
        ),
      );
    const load = async (tenant, heldHash, options) => {
      const response = await ownerState(tenant, heldHash, options);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    // Signs and sends exactly the drafted transaction from the owner wallet.
    const sendDraft = async (owner, draft) => {
      const hash = await set.wallet(owner).sendTransaction({
        to: draft.to,
        data: draft.data,
        value: draft.value,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      const tx = await client.getTransaction({ hash });
      assert.equal(tx.to.toLowerCase(), draft.to.toLowerCase());
      assert.equal(tx.input, draft.data);
      assert.equal(tx.value, 0n);
      assert.equal(tx.chainId, draft.chainId);
      return receipt;
    };
    const payoutBalance = () => client.getBalance({ address: payout.address });

    // Authorization on the owner handler.
    const first = await hold("Held invoice A");
    const hh = first.requestHash;
    for (const [label, options, expected] of [
      ["no session", { cookie: null }, 401],
      ["malformed session", { cookie: "guardian_session=nope" }, 401],
      [
        "agent credential as bearer",
        { cookie: null, extra: { authorization: `Bearer ${A.credential}` } },
        401,
      ],
      [
        "agent credential in the session cookie",
        { cookie: `guardian_session=${A.credential}` },
        401,
      ],
      ["wrong origin host", { host: "evil.example" }, 403],
    ]) {
      const response = await ownerState(A, hh, options);
      assert.equal(response.status, expected, label);
      const body = await response.json();
      assert.equal(body.heldPayment, undefined, label);
    }
    // Another owner's session cannot read or name Alice's vault.
    const crossRead = await ownerState(A, hh, {
      cookie: `guardian_session=${B.token}`,
    });
    assert.equal(crossRead.status, 403);
    assert.match((await crossRead.json()).error, /not available/);

    // 1. Approve then finalize through the console's drafts.
    const beforeAll = await payoutBalance();
    const stateA = await load(A, hh);
    assert.equal(stateA.heldPayment.status, "pending");
    assert.equal(stateA.vault, A.vault);
    assert.ok(
      stateA.heldPayments.some(
        (row) =>
          row.operationId === first.operationId && row.requestHash === hh,
      ),
    );
    // The console refuses to finalize before approval.
    assert.throws(() => consoleDraft(stateA, "held-finalize", hh), /pending/);
    const approve = consoleDraft(stateA, "held-approve", hh);
    assert.equal(approve.to, A.vault);
    assert.equal(approve.value, 0n);
    assert.deepEqual(
      decodeFunctionData({ abi: vaultAbi, data: approve.data }),
      {
        functionName: "approveHeld",
        args: [hh],
      },
    );

    // Other wallets cannot send the same draft: another owner, the agent signer.
    for (const intruder of [B.owner, agentA, relayer, admin])
      await assert.rejects(
        set.wallet(intruder).sendTransaction({
          to: approve.to,
          data: approve.data,
          value: 0n,
        }),
      );
    assert.equal((await load(A, hh)).heldPayment.status, "pending");
    assert.equal(await payoutBalance(), beforeAll);

    await sendDraft(A.owner, approve);
    assert.equal(await payoutBalance(), beforeAll, "approval moves no funds");
    const approvedState = await load(A, hh);
    assert.equal(approvedState.heldPayment.status, "approved");
    assert.equal((await status(first.operationId)).status, "held");
    // A second approval is refused by the console and by the contract.
    assert.throws(
      () => consoleDraft(approvedState, "held-approve", hh),
      /approved/,
    );
    await assert.rejects(sendDraft(A.owner, approve));

    const finalize = consoleDraft(approvedState, "held-finalize", hh);
    assert.deepEqual(
      decodeFunctionData({ abi: vaultAbi, data: finalize.data }),
      {
        functionName: "finalizeHeld",
        args: [hh],
      },
    );
    const finalized = await sendDraft(A.owner, finalize);
    assert.equal(await payoutBalance(), beforeAll + 50000n);
    const paid = await status(first.operationId);
    assert.equal(paid.status, "confirmed-executed", JSON.stringify(paid));
    assert.equal(
      paid.settlementTransactionHash,
      finalized.transactionHash.toLowerCase(),
    );
    const settlement = await verify(finalized.transactionHash);
    assert.equal(settlement.status, "confirmed-executed");
    assert.equal(settlement.requestHash, hh);
    assert.equal((await load(A, hh)).heldPayment.status, "executed");
    // Finalizing again pays nothing more.
    await assert.rejects(sendDraft(A.owner, finalize));
    assert.equal(await payoutBalance(), beforeAll + 50000n);

    // 2. Decline: no funds, no settlement hash.
    const second = await hold("Held invoice B");
    const beforeDecline = await payoutBalance();
    const declineState = await load(A, second.requestHash);
    const decline = consoleDraft(
      declineState,
      "held-decline",
      second.requestHash,
    );
    assert.deepEqual(
      decodeFunctionData({ abi: vaultAbi, data: decline.data }),
      {
        functionName: "declineHeld",
        args: [second.requestHash],
      },
    );
    assert.equal(decline.value, 0n);
    await assert.rejects(
      set
        .wallet(B.owner)
        .sendTransaction({ to: decline.to, data: decline.data }),
    );
    await sendDraft(A.owner, decline);
    const declined = await status(second.operationId);
    assert.equal(declined.status, "held-declined");
    assert.equal(declined.settlementTransactionHash, null);
    assert.equal(await payoutBalance(), beforeDecline);
    const declinedState = await load(A, second.requestHash);
    assert.equal(declinedState.heldPayment.status, "declined");
    assert.throws(
      () => consoleDraft(declinedState, "held-approve", second.requestHash),
      /declined/,
    );
    assert.throws(
      () => consoleDraft(declinedState, "held-finalize", second.requestHash),
      /declined/,
    );
    await assert.rejects(
      set.wallet(A.owner).sendTransaction({
        to: A.vault,
        data: encodeFunctionData({
          abi: vaultAbi,
          functionName: "finalizeHeld",
          args: [second.requestHash],
        }),
      }),
    );
    assert.equal(await payoutBalance(), beforeDecline);

    // 3. Unknown request hash and expired hold.
    const unknown = `0x${"ab".repeat(32)}`;
    const unknownState = await load(A, unknown);
    assert.equal(unknownState.heldPayment, null);
    assert.throws(
      () => consoleDraft(unknownState, "held-approve", unknown),
      /Load the held request/,
    );
    assert.throws(
      () => consoleDraft(unknownState, "held-approve", "0x1234"),
      /verifier link/,
    );
    await assert.rejects(
      set.wallet(A.owner).sendTransaction({
        to: A.vault,
        data: encodeFunctionData({
          abi: vaultAbi,
          functionName: "approveHeld",
          args: [unknown],
        }),
      }),
    );
    // Bob's vault does not know Alice's request hash either.
    assert.equal((await load(B, hh)).heldPayment, null);

    const third = await hold("Held invoice C");
    const livePending = await load(A, third.requestHash);
    const staleApprove = consoleDraft(
      livePending,
      "held-approve",
      third.requestHash,
    );
    await client.request({ method: "evm_increaseTime", params: [3600] });
    await client.request({ method: "evm_mine", params: [] });
    const expiredState = await load(A, third.requestHash);
    assert.equal(expiredState.heldPayment.status, "pending");
    assert.throws(
      () => consoleDraft(expiredState, "held-approve", third.requestHash),
      /passed its deadline/,
    );
    // A draft made before expiry still cannot approve once the deadline passed.
    const beforeExpired = await payoutBalance();
    await assert.rejects(sendDraft(A.owner, staleApprove));
    assert.equal(await payoutBalance(), beforeExpired);
    assert.equal(
      (await status(third.operationId)).status,
      "held-expired-unclosed",
    );
  },
);
