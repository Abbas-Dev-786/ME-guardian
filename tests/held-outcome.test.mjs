import assert from "node:assert/strict";
import test from "node:test";
import { heldOutcome } from "../web/server/payments/held-outcome.mjs";

const deployment = {
  chainId: 400,
  vault: "0x0000000000000000000000000000000000000001",
};
const requestHash = `0x${"ab".repeat(32)}`;
const settlementTxHash = `0x${"cd".repeat(32)}`;
const PENDING = 1n;

// A chain where the recorded settlement transaction fails in the given way
// and the vault reports the hold with `holdStatus`.
const chain = ({ transactionError, holdStatus, deadline = 5000n }) => ({
  getChainId: async () => 400,
  getTransaction: async () => {
    throw transactionError;
  },
  getTransactionReceipt: async () => {
    throw transactionError;
  },
  getBlock: async () => ({ timestamp: 1000n }),
  readContract: async ({ functionName }) => {
    assert.equal(functionName, "getHeldPayment");
    return [{ deadline }, holdStatus, 0n];
  },
});
const notFound = Object.assign(new Error("not found"), {
  name: "TransactionNotFoundError",
});

test("a recorded settlement that left the chain gives way to the vault's state", async () => {
  // The finalizeHeld transaction was dropped by a reorganization: the RPC no
  // longer knows it, and the vault says the hold is pending again.
  const outcome = await heldOutcome(
    chain({ transactionError: notFound, holdStatus: PENDING }),
    deployment,
    { requestHash, heldBlock: 1n, settlementTxHash, confirmations: 1 },
  );
  assert.equal(outcome.status, "held");
  assert.equal(
    outcome.clearSettlement,
    true,
    "the stale settlement is cleared",
  );
});

test("when the RPC cannot answer, the last recorded result is kept", async () => {
  await assert.rejects(
    heldOutcome(
      chain({
        transactionError: new Error("socket hang up"),
        holdStatus: PENDING,
      }),
      deployment,
      { requestHash, heldBlock: 1n, settlementTxHash, confirmations: 1 },
    ),
    /temporarily unavailable/,
  );
});
