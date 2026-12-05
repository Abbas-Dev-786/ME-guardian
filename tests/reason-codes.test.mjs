import assert from "node:assert/strict";
import test from "node:test";
import reasonCodeMap from "../web/shared/reason-codes.json" with { type: "json" };

test("published policy reason codes are complete, ordered, and unique", () => {
  assert.equal(reasonCodeMap.version, 1);
  assert.equal(reasonCodeMap.codes.length, 15);

  const names = new Set();
  for (const [index, reason] of reasonCodeMap.codes.entries()) {
    assert.equal(reason.code, index);
    assert.match(reason.name, /^[A-Z][A-Z0-9_]+$/);
    assert.ok(reason.meaning.length > 0);
    assert.equal(names.has(reason.name), false);
    names.add(reason.name);
  }
});
