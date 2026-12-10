import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeFunctionData, zeroAddress } from "viem";
import { openPaymentDatabase } from "../web/server/payments/storage.mjs";
import { reconcileRelayerNonce } from "../web/server/payments/reconcile-submission.mjs";
import { paymentIntentDigest } from "../web/shared/typed-data.mjs";
import vaultAbi from "../web/shared/abi/GuardianVault.json" with { type: "json" };

const owner = "0x2222222222222222222222222222222222222222";
const vault = "0x1111111111111111111111111111111111111111";
const relayer = "0x3333333333333333333333333333333333333333";
const recipient = "0x4444444444444444444444444444444444444444";
const digest = `0x${"11".repeat(32)}`;
const originalHash = `0x${"aa".repeat(32)}`;
const replacementHash = `0x${"bb".repeat(32)}`;
const blockHash = `0x${"cc".repeat(32)}`;
const operationId = "0f2b4eb7-8ec0-4b09-b1e2-51294e758dfa";
const deployment = { vault };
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
const requestHash = paymentIntentDigest(400, vault, intent);
const originalInput = encodeFunctionData({
  abi: vaultAbi,
  functionName: "requestPayment",
  args: [intent, `0x${"11".repeat(65)}`],
});

async function reconcileWith(transaction) {
  const root = mkdtempSync(join(tmpdir(), "guardian-reconcile-test-"));
  const { db, statePath } = openPaymentDatabase(
    root,
    join(root, "test.sqlite"),
  );
  try {
    db.prepare(
      `INSERT INTO payment_operations
      (operation_id,owner_address,payload_hash,status,created_at,updated_at,tx_hash,request_hash,prepared_block,relayer_address,relayer_nonce,broadcast_after_block,submission_started_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      operationId,
      owner.toLowerCase(),
      digest,
      "submission-unknown",
      1,
      1,
      originalHash,
      requestHash,
      1,
      relayer.toLowerCase(),
      "7",
      1,
      1,
    );
    const row = db
      .prepare("SELECT * FROM payment_operations WHERE operation_id=?")
      .get(operationId);
    const block = { hash: blockHash, transactions: [transaction] };
    const client = {
      getBlockNumber: async () => 10n,
      getBlock: async () => block,
    };
    const result = await reconcileRelayerNonce({
      db,
      row,
      client,
      deployment,
      chainId: 400,
    });
    const transactions = db
      .prepare(
        "SELECT * FROM payment_operation_transactions WHERE operation_id=?",
      )
      .all(operationId);
    return { result, transactions, statePath };
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("recognizes a mined same-request fee replacement", async () => {
  const replacement = await reconcileWith({
    hash: replacementHash,
    from: relayer,
    nonce: 7n,
    to: vault,
    input: originalInput,
    value: 0n,
  });

  assert.equal(replacement.result.status, "submitted");
  assert.equal(replacement.result.tx_hash, replacementHash);
  assert.equal(replacement.result.replacement_hash, replacementHash);
  assert.equal(
    replacement.transactions[0].transaction_kind,
    "same-request-replacement",
  );
});

test("recognizes a mined modified payment replacement", async () => {
  const changedIntent = { ...intent, amount: 51n };
  const replacement = await reconcileWith({
    hash: replacementHash,
    from: relayer,
    nonce: 7n,
    to: vault,
    input: encodeFunctionData({
      abi: vaultAbi,
      functionName: "requestPayment",
      args: [changedIntent, `0x${"22".repeat(65)}`],
    }),
    value: 0n,
  });

  assert.equal(replacement.result.status, "replaced");
  assert.equal(replacement.result.tx_hash, originalHash);
  assert.equal(replacement.result.replacement_hash, replacementHash);
  assert.equal(
    replacement.transactions[0].transaction_kind,
    "modified-request-replacement",
  );
});

test("recognizes a mined self-send cancellation replacement", async () => {
  const cancellation = await reconcileWith({
    hash: replacementHash,
    from: relayer,
    nonce: 7n,
    to: relayer,
    input: "0x",
    value: 0n,
  });

  assert.equal(cancellation.result.status, "replaced");
  assert.equal(cancellation.result.tx_hash, originalHash);
  assert.equal(cancellation.result.replacement_hash, replacementHash);
  assert.equal(cancellation.transactions[0].transaction_kind, "cancellation");
  assert.match(cancellation.result.status_detail, /cancellation/i);
});
