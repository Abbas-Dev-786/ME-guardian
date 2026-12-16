import assert from "node:assert/strict";
import test from "node:test";
import { cancellationFees } from "../web/server/payments/relayer-cancel.mjs";

test("a cancellation pays at least 12.5% more than the stuck transaction", () => {
  const fees = cancellationFees(
    { type: "eip1559", maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n },
    { maxFeePerGas: 900n, maxPriorityFeePerGas: 50n },
  );
  assert.equal(fees.maxPriorityFeePerGas, 113n);
  assert.equal(fees.maxFeePerGas, 1126n);
  // A higher current estimate wins.
  const busy = cancellationFees(
    { type: "eip1559", maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n },
    { maxFeePerGas: 5000n, maxPriorityFeePerGas: 400n },
  );
  assert.deepEqual(
    [busy.maxFeePerGas, busy.maxPriorityFeePerGas],
    [5000n, 400n],
  );
  const legacy = cancellationFees(
    { type: "legacy", gasPrice: 7n },
    { gasPrice: 7n },
  );
  assert.deepEqual(legacy, { type: "legacy", gasPrice: 8n });
});
