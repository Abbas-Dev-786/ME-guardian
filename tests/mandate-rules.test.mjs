import assert from "node:assert/strict";
import test from "node:test";
import {
  MandateConflict,
  requireEnrollmentAllowed,
  requireOnlyActive,
} from "../web/server/vaults/mandates.mjs";

const m = (agentId, active) => ({ agentId, active });

test("payments need the selected agent to be the vault's only active mandate", () => {
  assert.doesNotThrow(() =>
    requireOnlyActive([m("1", true), m("2", false)], "1"),
  );
  assert.throws(
    () => requireOnlyActive([m("1", true), m("2", true)], "1"),
    MandateConflict,
  );
  assert.throws(
    () => requireOnlyActive([m("1", false), m("2", true)], "1"),
    /not the selected agent/,
  );
  assert.throws(() => requireOnlyActive([], "1"), /no active agent mandate/);
  try {
    requireOnlyActive([m("1", true), m("2", true), m("3", true)], "1");
  } catch (error) {
    assert.deepEqual(
      error.mandates.map((x) => x.agentId),
      ["1", "2", "3"],
    );
  }
});

test("enrollment is the first mandate or replaces exactly the active one", () => {
  assert.doesNotThrow(() => requireEnrollmentAllowed([], null));
  assert.doesNotThrow(() => requireEnrollmentAllowed([m("4", false)], null));
  assert.doesNotThrow(() => requireEnrollmentAllowed([m("4", true)], "4"));
  assert.throws(
    () => requireEnrollmentAllowed([m("4", true)], null),
    /Replace it/,
  );
  assert.throws(
    () => requireEnrollmentAllowed([m("4", true)], "5"),
    MandateConflict,
  );
  assert.throws(
    () => requireEnrollmentAllowed([m("4", true), m("5", true)], "4"),
    /Revoke the extra/,
  );
  assert.throws(
    () => requireEnrollmentAllowed([], "4"),
    /no active mandate to replace/,
  );
});
