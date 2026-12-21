import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  zeroAddress,
} from "viem";
import { readPaymentReceipt } from "../web/server/verification/payment-receipt.mjs";
import { paymentIntentDigest } from "../web/shared/typed-data.mjs";
import vaultAbi from "../web/shared/abi/GuardianVault.json" with { type: "json" };

const vault = "0x1111111111111111111111111111111111111111";
const owner = "0x2222222222222222222222222222222222222222";
const recipient = "0x3333333333333333333333333333333333333333";
const passport = "0x4444444444444444444444444444444444444444";
const identity = "0x5555555555555555555555555555555555555555";
const digest = `0x${"11".repeat(32)}`;
const txHash = `0x${"22".repeat(32)}`;
const blockHash = `0x${"33".repeat(32)}`;
const deployment = {
  chainId: 400,
  vault,
  passportRegistry: passport,
  identityRegistry: identity,
};

function fixture() {
  const intent = {
    agentId: 1n,
    agentSigner: owner,
    asset: zeroAddress,
    payeeId: digest,
    payeeVersion: 1n,
    proposedRecipient: recipient,
    amount: 50n,
    nonce: 9n,
    deadline: 1700n,
    policyVersion: 3n,
    purposeHash: digest,
  };
  const requestHash = paymentIntentDigest(deployment.chainId, vault, intent);
  const denied = {
    address: vault,
    topics: encodeEventTopics({
      abi: vaultAbi,
      eventName: "PaymentDenied",
      args: { requestHash, agentId: intent.agentId },
    }),
    data: encodeAbiParameters([{ type: "uint16" }], [9]),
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
      [recipient, 2n, false, 4n],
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
      args: [intent, `0x${"11".repeat(65)}`],
    }),
  };
  const receipt = {
    status: "success",
    blockNumber: 100n,
    blockHash,
    transactionIndex: 1,
    logs: [denied, context],
  };
  const block = { number: 100n, hash: blockHash, timestamp: 1500n };
  const state = {
    owner,
    frozen: false,
    policyVersion: 4n,
    approvedPayees: [recipient, 2n, false, digest],
    getMandate: {
      revoked: false,
      issuerId: digest,
      epoch: 1n,
      expiresAt: 2000n,
    },
    isEpochQuarantined: false,
  };
  const client = {
    getChainId: async () => 400,
    getTransaction: async () => transaction,
    getTransactionReceipt: async () => receipt,
    getBlock: async () => block,
    getBlockNumber: async () => 100n,
    readContract: async ({ functionName }) => state[functionName],
  };
  return { client, transaction, receipt, block, intent, denied, context };
}

test("a denial after payee revocation preserves signed and decision-time versions", async () => {
  const { client } = fixture();
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "confirmed-denied");
  assert.equal(result.reasonCode, 9);
  assert.equal(result.intent.payeeVersion, "1");
  assert.equal(result.decisionContext.payeeVersion, "2");
  assert.equal(result.current.payee.active, false);
  assert.equal(result.movement.source, "confirmed-denial-no-transfer");
});

test("a held request is awaiting owner review and has no transfer evidence", async () => {
  const { client, transaction, receipt, intent } = fixture();
  const requestHash = paymentIntentDigest(deployment.chainId, vault, intent);
  const held = {
    address: vault,
    topics: encodeEventTopics({
      abi: vaultAbi,
      eventName: "PaymentHeld",
      args: { requestHash, agentId: intent.agentId },
    }),
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }],
      [intent.amount, intent.deadline],
    ),
    logIndex: 2,
  };
  const heldContext = fixture().context;
  heldContext.data = encodeAbiParameters(
    [
      { type: "address" },
      { type: "uint64" },
      { type: "bool" },
      { type: "uint64" },
    ],
    [recipient, 2n, false, intent.policyVersion],
  );
  receipt.logs = [held, heldContext];
  transaction.input = encodeFunctionData({
    abi: vaultAbi,
    functionName: "requestPayment",
    args: [intent, `0x${"11".repeat(65)}`],
  });
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "held");
  assert.equal(result.decision, "PaymentHeld");
  assert.equal(result.reasonCode, null);
  assert.equal(
    result.decisionContext.policyVersion,
    intent.policyVersion.toString(),
  );
  assert.deepEqual(result.movement, {
    source: "confirmed-held-no-transfer",
    verified: true,
  });
});

test("an unrelated reverted transaction is not presented as a vault payment", async () => {
  const { client, transaction, receipt } = fixture();
  transaction.to = recipient;
  receipt.status = "reverted";
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "invalid");
});

test("a reverted non-payment vault call is not presented as a payment", async () => {
  const { client, transaction, receipt } = fixture();
  transaction.input = encodeFunctionData({
    abi: vaultAbi,
    functionName: "setFrozen",
    args: [true],
  });
  receipt.status = "reverted";
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "invalid");
});

test("decision logs emitted by another contract cannot prove a payment decision", async () => {
  const { client, denied } = fixture();
  denied.address = recipient;
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "missing-context");
});

test("a receipt from a non-canonical block is reported as orphaned", async () => {
  const { client, block } = fixture();
  block.hash = `0x${"44".repeat(32)}`;
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "orphaned");
});

test("a current-state outage preserves the canonical historical decision", async () => {
  const { client } = fixture();
  client.readContract = async () => {
    throw new Error("Current chain read unavailable");
  };
  const result = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(result.status, "confirmed-denied");
  assert.equal(result.reasonCode, 9);
  assert.equal(result.current, null);
  assert.equal(result.currentUnavailable, true);
  assert.equal(result.decisionContext.payeeVersion, "2");
});

test("token movement requires an exact receipt-specific transfer from the configured asset", async () => {
  const { client, transaction, receipt, intent } = fixture();
  const token = "0x6666666666666666666666666666666666666666";
  intent.asset = token;
  const requestHash = paymentIntentDigest(deployment.chainId, vault, intent);
  transaction.input = encodeFunctionData({
    abi: vaultAbi,
    functionName: "requestPayment",
    args: [intent, `0x${"11".repeat(65)}`],
  });
  const executed = {
    address: vault,
    topics: encodeEventTopics({
      abi: vaultAbi,
      eventName: "PaymentExecuted",
      args: { requestHash, payeeId: intent.payeeId },
    }),
    data: encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }],
      [recipient, intent.amount],
    ),
    logIndex: 1,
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
      [recipient, 1n, true, 3n],
    ),
    logIndex: 2,
  };
  const transferAbi = [
    {
      type: "event",
      name: "Transfer",
      inputs: [
        { name: "from", type: "address", indexed: true },
        { name: "to", type: "address", indexed: true },
        { name: "value", type: "uint256", indexed: false },
      ],
    },
  ];
  const transfer = {
    address: token,
    topics: encodeEventTopics({
      abi: transferAbi,
      eventName: "Transfer",
      args: { from: vault, to: recipient },
    }),
    data: encodeAbiParameters([{ type: "uint256" }], [50n]),
    logIndex: 0,
  };
  receipt.logs = [transfer, executed, context];
  const confirmed = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(confirmed.status, "confirmed-executed");
  assert.equal(confirmed.movement.source, "token-transfer-log");
  assert.equal(confirmed.movement.verified, true);
  transfer.data = encodeAbiParameters([{ type: "uint256" }], [75n]);
  const wrongAmount = await readPaymentReceipt(client, deployment, txHash, 1);
  assert.equal(wrongAmount.status, "confirmed-executed");
  assert.equal(wrongAmount.movement.verified, false);
  assert.equal(wrongAmount.movement.source, "unverified-token-movement");
});
