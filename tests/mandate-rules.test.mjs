import assert from "node:assert/strict";
import test from "node:test";
import {
  MandateConflict,
  requireEnrollmentAllowed,
  requireOnlyActive,
} from "../web/server/vaults/mandates.mjs";

const m = (agentId, active) => ({ agentId, active });
// A complete list, as currentMandates returns it.
const all = (...mandates) => ({ mandates, complete: true, truncated: false });

test("payments need the selected agent to be the vault's only active mandate", () => {
  assert.doesNotThrow(() =>
    requireOnlyActive(all(m("1", true), m("2", false)), "1"),
  );
  assert.throws(
    () => requireOnlyActive(all(m("1", true), m("2", true)), "1"),
    MandateConflict,
  );
  assert.throws(
    () => requireOnlyActive(all(m("1", false), m("2", true)), "1"),
    /not the selected agent/,
  );
  assert.throws(() => requireOnlyActive(all(), "1"), /no active agent mandate/);
  try {
    requireOnlyActive(all(m("1", true), m("2", true), m("3", true)), "1");
  } catch (error) {
    assert.deepEqual(
      error.mandates.map((x) => x.agentId),
      ["1", "2", "3"],
    );
  }
});

test("enrollment is the first mandate or replaces exactly the active one", () => {
  assert.doesNotThrow(() => requireEnrollmentAllowed(all(), null));
  assert.doesNotThrow(() => requireEnrollmentAllowed(all(m("4", false)), null));
  assert.doesNotThrow(() => requireEnrollmentAllowed(all(m("4", true)), "4"));
  assert.throws(
    () => requireEnrollmentAllowed(all(m("4", true)), null),
    /Replace it/,
  );
  assert.throws(
    () => requireEnrollmentAllowed(all(m("4", true)), "5"),
    MandateConflict,
  );
  assert.throws(
    () => requireEnrollmentAllowed(all(m("4", true), m("5", true)), "4"),
    /Revoke the extra/,
  );
  assert.throws(
    () => requireEnrollmentAllowed(all(), "4"),
    /no active mandate to replace/,
  );
});

test("both rules refuse a list that may leave out an active mandate", () => {
  const one = [m("1", true)];
  for (const check of [
    (list) => requireOnlyActive(list, "1"),
    (list) => requireEnrollmentAllowed(list, "1"),
  ]) {
    // More mandates stored than were read.
    assert.throws(
      () => check({ mandates: one, complete: false, truncated: true }),
      (error) =>
        error instanceof MandateConflict &&
        /more agent mandates enrolled than Guardian can check/.test(
          error.message,
        ) &&
        /Revoke every mandate you do not use/.test(error.message),
    );
    // Older blocks not yet scanned for enrollments.
    assert.throws(
      () => check({ mandates: one, complete: false, truncated: false }),
      (error) =>
        error instanceof MandateConflict &&
        /not finished reading/.test(error.message),
    );
    // No completeness information at all: a bare array, or a result without
    // `complete` (for example, from vaultMandates alone).
    assert.throws(() => check(one), MandateConflict);
    assert.throws(() => check({ mandates: one }), MandateConflict);
    assert.throws(() => check(undefined), TypeError);
  }
});
