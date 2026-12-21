import assert from "node:assert/strict";
import test from "node:test";
import demo from "../web/shared/demo-examples.json" with { type: "json" };
import {
  matchingRecord,
  simulateVault,
  toBaseUnits,
  validateDemoInvoice,
} from "../web/shared/demo-simulation.mjs";

const { approvedPayout, perTransactionCap, presets } = demo.simulation;
const base = { approvedPayout, perTransactionCap, amount: "0.0001" };
const attacker = presets.find((p) => p.id === "changed").payout;

test("the simulation decides like the vault for the recorded scenarios", () => {
  const run = (over) =>
    simulateVault({ ...base, proposedRecipient: approvedPayout, ...over });
  assert.deepEqual(run({}), { outcome: "executed", reasonCode: null });
  assert.deepEqual(run({ proposedRecipient: attacker }), {
    outcome: "denied",
    reasonCode: 10,
  });
  assert.deepEqual(run({ mandateRevoked: true }), {
    outcome: "denied",
    reasonCode: 2,
  });
  // Revocation is checked before the recipient, as in the contract.
  assert.equal(
    run({ mandateRevoked: true, proposedRecipient: attacker }).reasonCode,
    2,
  );
  assert.equal(
    run({ proposedRecipient: approvedPayout.toLowerCase() }).outcome,
    "executed",
  );
  assert.equal(run({ amount: "0" }).reasonCode, 11);
  assert.equal(run({ amount: "0.00025" }).outcome, "executed");
  assert.equal(run({ amount: "0.000250000000000001" }).reasonCode, 12);
  assert.equal(run({ proposedRecipient: "0x12" }).outcome, "invalid");
  assert.equal(run({ amount: "1e3" }).outcome, "invalid");
});

test("the changed-address invoice is the default and is denied", () => {
  // The simulator opens on presets[0], so the attack is the first thing shown.
  assert.equal(presets[0].id, "changed");
  assert.equal(
    simulateVault({ ...base, proposedRecipient: presets[0].payout }).reasonCode,
    10,
  );
});

test("demo presets pass the same invoice grounding used for real proposals", () => {
  for (const preset of presets)
    assert.deepEqual(
      validateDemoInvoice({
        preset,
        payout: preset.payout,
        amount: demo.simulation.amount,
      }),
      { ok: true },
      preset.id,
    );
  const changed = presets.find((preset) => preset.id === "changed");
  assert.deepEqual(
    validateDemoInvoice({
      preset: changed,
      payout: "0x000000000000000000000000000000000000dEaD",
      amount: demo.simulation.amount,
    }),
    { ok: true },
  );
});

test("amounts convert exactly and each outcome links to its real record", () => {
  assert.equal(toBaseUnits("0.0001"), 100000000000000n);
  assert.equal(toBaseUnits("0.0000000000000000001"), null);
  const find = (result) => matchingRecord(result, demo.scenarios)?.id;
  assert.equal(find({ outcome: "executed" }), "executed");
  assert.equal(find({ outcome: "denied", reasonCode: 10 }), "changed-address");
  assert.equal(find({ outcome: "denied", reasonCode: 2 }), "revoked-mandate");
  assert.equal(find({ outcome: "denied", reasonCode: 12 }), undefined);
});
