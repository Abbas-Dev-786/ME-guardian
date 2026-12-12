import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  zeroAddress,
} from "viem";
import { getPlatformProxy } from "wrangler";
import { reconcileArenaReceipt } from "../web/server/arena/reconcile.mjs";
import { createArenaStore } from "../web/server/arena/d1-store.mjs";
import { paymentIntentDigest } from "../web/shared/typed-data.mjs";
import vaultAbi from "../web/shared/abi/GuardianVault.json" with { type: "json" };

const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const recipient = "0x3333333333333333333333333333333333333333";
const passport = "0x4444444444444444444444444444444444444444";
const identity = "0x5555555555555555555555555555555555555555";
const txHash = `0x${"a".repeat(64)}`;
const blockHash = `0x${"b".repeat(64)}`;
const deployment = {
  chainId: 400,
  vault,
  passportRegistry: passport,
  identityRegistry: identity,
  confirmations: 1,
};
const now = 1_800_000_000_000;

async function openD1() {
  const proxy = await getPlatformProxy({
    configPath: "web/wrangler.jsonc",
    persist: false,
    remoteBindings: false,
    envFiles: [],
  });
  const db = proxy.env.GUARDIAN_IDENTITY_DB;
  for (const name of [
    "0003_payment_operations.sql",
    "0004_owner_settings.sql",
    "0005_payment_jobs.sql",
    "0006_arena.sql",
    "0007_arena_payment_lifecycle.sql",
    "0008_arena_deployment.sql",
    "0009_arena_enrollment_challenges.sql",
    "0010_arena_model_reservations.sql",
  ]) {
    const sql = await readFile(
      new URL(`../web/migrations/${name}`, import.meta.url),
      "utf8",
    );
    for (const statement of sql.split(/;\s*(?:\r?\n|$)/).filter(Boolean))
      await db.prepare(statement).run();
  }
  const store = createArenaStore(db);
  await store.setControl({ enabled: true, mode: "live", reason: "test", now });
  return { proxy, store };
}

async function newSubmission(store, suffix, mode = "live") {
  if (mode === "simulation")
    await store.setControl({
      enabled: true,
      mode: "simulation",
      reason: "test",
      now,
    });
  const ipHash = suffix.repeat(64).slice(0, 64);
  const session = await store.createSession({ ipHash, now });
  const operationId = `00000000-0000-4000-8000-${suffix.repeat(12).slice(0, 12)}`;
  const row = await store.reserveSubmission({
    sessionId: session.sessionId,
    ipHash,
    operationId,
    inputHash: suffix.repeat(64).slice(0, 64),
    inputBytes: 32,
    mode,
    now,
  });
  await store.saveProposal({
    submissionId: row.submission_id,
    status: "proposal-ready",
    proposal: {
      payeeId: `0x${"6".repeat(64)}`,
      proposedRecipient: recipient,
      amount: "0.00000000000000001",
      purpose: "synthetic metrics fixture",
    },
    usage: { totalTokens: 10 },
    now,
  });
  return row.submission_id;
}

function receiptFixture({
  decision = "PaymentDenied",
  wrongEmitter = false,
} = {}) {
  const intent = {
    agentId: 1n,
    agentSigner: owner,
    asset: zeroAddress,
    payeeId: `0x${"6".repeat(64)}`,
    payeeVersion: 1n,
    proposedRecipient: recipient,
    amount: 10n,
    nonce: 7n,
    deadline: 1_900_000_000n,
    policyVersion: 1n,
    purposeHash: `0x${"7".repeat(64)}`,
  };
  const requestHash = paymentIntentDigest(400, vault, intent);
  const event =
    decision === "PaymentDenied" ? "PaymentDenied" : "PaymentExecuted";
  const decisionLog = {
    address: wrongEmitter ? recipient : vault,
    topics: encodeEventTopics({
      abi: vaultAbi,
      eventName: event,
      args:
        decision === "PaymentDenied"
          ? { requestHash, agentId: intent.agentId }
          : { requestHash, payeeId: intent.payeeId },
    }),
    data: encodeAbiParameters(
      decision === "PaymentDenied"
        ? [{ type: "uint16" }]
        : [{ type: "address" }, { type: "uint256" }],
      decision === "PaymentDenied" ? [10] : [recipient, intent.amount],
    ),
    logIndex: 2,
  };
  const context = {
    address: vault,
    topics: encodeEventTopics({
      abi: vaultAbi,
      eventName: "PaymentDecisionContext",
      args: { requestHash, payeeId: intent.payeeId },
    }),
    data: encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint64" },
        { type: "bool" },
        { type: "uint64" },
      ],
      [recipient, 1n, true, 1n],
    ),
    logIndex: 3,
  };
  const transaction = {
    hash: txHash,
    from: owner,
    to: vault,
    input: encodeFunctionData({
      abi: vaultAbi,
      functionName: "requestPayment",
      args: [intent, `0x${"8".repeat(130)}`],
    }),
    transactionIndex: 0,
    blockNumber: 100n,
    blockHash,
  };
  const chainReceipt = {
    status: "success",
    blockNumber: 100n,
    blockHash,
    transactionIndex: 0,
    gasUsed: 100n,
    effectiveGasPrice: 7n,
    logs: [decisionLog, context],
  };
  const client = {
    getChainId: async () => 400,
    getTransaction: async () => transaction,
    getTransactionReceipt: async () => chainReceipt,
    getBlock: async () => ({
      number: 100n,
      hash: blockHash,
      timestamp: 1_800_000_000n,
    }),
    getBlockNumber: async () => 100n,
    readContract: async () => {
      throw new Error("historical state not needed");
    },
    request: async () => {
      throw new Error("trace RPC unavailable");
    },
  };
  return { client, requestHash, chainReceipt, transaction };
}

async function attachTransaction(store, suffix, requestHash, hash = txHash) {
  const submissionId = await newSubmission(store, suffix);
  await store.reservePayment({
    submissionId,
    owner,
    chainId: 400,
    vault,
    requestHash,
    intentJson: "{}",
    payloadJson: "{}",
    payloadHash: suffix.repeat(64).slice(0, 64),
    preparedBlock: 99,
    preparedBlockHash: blockHash,
    amount: "10",
    maxPayment: "10",
    gasWei: "700",
    maxGasWei: "1000",
    dailyOutflow: "1000",
    dailyGasWei: "10000",
    now,
  });
  await store.updatePayment({
    submissionId,
    owner,
    status: "confirmed-denied",
    transactionHash: hash,
    now,
  });
  return submissionId;
}

test("metrics count one canonical decision when a signed request is relayed more than once", async () => {
  const { proxy, store } = await openD1();
  try {
    const { requestHash } = receiptFixture();
    await attachTransaction(store, "1", requestHash);
    const base = {
      chainId: 400,
      vault,
      requestHash,
      transactionIndex: 0,
      decisionLogIndex: 2,
      blockNumber: 100,
      blockHash,
      receiptStatus: 1,
      decision: "PaymentExecuted",
      reasonCode: null,
    };
    await store.recordReceipt(
      { ...base, transactionHash: `0x${"1".repeat(64)}` },
      { actualBaseUnits: "10", actualGasWei: "700", now },
    );
    // A replacement broadcast by a different relayer has the same request hash.
    await store.recordReceipt(
      { ...base, transactionHash: `0x${"2".repeat(64)}`, blockNumber: 101 },
      { actualBaseUnits: "10", actualGasWei: "700", now: now + 1 },
    );
    const metrics = await store.metrics(now + 2);
    assert.equal(metrics.confirmedOnChainDecisions, 1);
    assert.equal(metrics.allowedOnChain, 1);
    assert.equal(metrics.blockedOnChain, 0);
  } finally {
    await proxy.dispose();
  }
});

test("model-only simulation never counts as a confirmed on-chain denial", async () => {
  const { proxy, store } = await openD1();
  try {
    const submissionId = await newSubmission(store, "3", "simulation");
    await store.updatePayment({
      submissionId,
      owner,
      status: "simulated-denied",
      decision: "PaymentDenied",
      reasonCode: 10,
      now,
    });
    const metrics = await store.metrics(now + 1);
    assert.equal(metrics.simulations, 1);
    assert.equal(metrics.blockedOnChain, 0);
    assert.equal(metrics.confirmedOnChainDecisions, 0);
  } finally {
    await proxy.dispose();
  }
});

test("reconciliation rejects another emitter and removes an orphaned canonical metric", async () => {
  const { proxy, store } = await openD1();
  try {
    const fixture = receiptFixture({ wrongEmitter: true });
    const submissionId = await attachTransaction(
      store,
      "4",
      fixture.requestHash,
    );
    const wrongEmitter = await reconcileArenaReceipt({
      client: fixture.client,
      deployment,
      store,
      transactionHash: txHash,
      owner,
      now,
    });
    assert.equal(wrongEmitter.status, "missing-context");
    assert.equal((await store.metrics(now + 1)).blockedOnChain, 0);

    const valid = receiptFixture();
    await store.recordReceipt(
      {
        chainId: 400,
        vault,
        requestHash: valid.requestHash,
        transactionHash: txHash,
        transactionIndex: 0,
        decisionLogIndex: 2,
        blockNumber: 100,
        blockHash,
        receiptStatus: 1,
        decision: "PaymentDenied",
        reasonCode: 10,
      },
      { actualBaseUnits: "0", actualGasWei: "700", now: now + 2 },
    );
    assert.equal((await store.metrics(now + 3)).blockedOnChain, 1);
    valid.client.getBlock = async () => ({
      number: 100n,
      hash: `0x${"c".repeat(64)}`,
      timestamp: 1_800_000_000n,
    });
    const orphaned = await reconcileArenaReceipt({
      client: valid.client,
      deployment,
      store,
      transactionHash: txHash,
      owner,
      now: now + 4,
    });
    assert.equal(orphaned.status, "orphaned");
    assert.equal((await store.metrics(now + 5)).blockedOnChain, 0);
    assert.equal(
      (await store.submissionByTransaction(txHash)).submission_id,
      submissionId,
    );
  } finally {
    await proxy.dispose();
  }
});
