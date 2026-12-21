import assert from "node:assert/strict";
import test from "node:test";
import {
  attemptIsOpen,
  classifyConnectState,
  clampDays,
  decisionBody,
  durationCap,
  lookupOutcome,
  normalizeHumanCode,
  requestedScopeList,
  selectScopes,
  toggleScope,
} from "../web/app/connect/mcp/connect-logic.mjs";

const SIGNER = "0x" + "ab".repeat(20);
const NOW = Date.UTC(2026, 11, 21);
const inDays = (days) => String(Math.floor(NOW / 1000) + days * 86_400 + 60);
const vault = { vault: "0x" + "11".repeat(20), source: "factory" };
const mandate = (extra = {}) => ({
  agentId: "7",
  signer: SIGNER,
  active: true,
  revoked: false,
  expired: false,
  selected: true,
  expiresAt: inDays(10),
  ...extra,
});
const classify = (agents, extra = {}) =>
  classifyConnectState({
    vault,
    agents: { complete: true, truncated: false, blocked: false, ...agents },
    signer: SIGNER,
    now: NOW,
    ...extra,
  });

test("human code normalisation", () => {
  assert.equal(normalizeHumanCode("abcd-2345"), "ABCD-2345");
  assert.equal(normalizeHumanCode(" abcd 2345 "), "ABCD-2345");
  assert.equal(normalizeHumanCode("ABCD2345"), "ABCD-2345");
  for (const bad of [
    "",
    "ABCD-234",
    "ABCD-23456",
    "ABCD-2O45", // O is not in the alphabet
    "ABCD-2I45",
    "ABCD-2045",
    "ABCD-2145",
    "ABCD-2L45",
    "ABCD_2345",
    null,
    undefined,
    12345678,
  ])
    assert.equal(normalizeHumanCode(bad), null, String(bad));
});

test("scope selection always includes status and never expands", () => {
  assert.deepEqual(requestedScopeList(["payments"]), ["status", "payments"]);
  assert.deepEqual(requestedScopeList("proposals,payments"), [
    "status",
    "proposals",
    "payments",
  ]);
  assert.deepEqual(requestedScopeList(["bogus", "status"]), ["status"]);
  assert.deepEqual(selectScopes(["status", "payments"], []), ["status"]);
  assert.deepEqual(selectScopes(["status", "payments"], ["payments"]), [
    "status",
    "payments",
  ]);
  // Not requested, so it cannot be granted.
  assert.deepEqual(selectScopes(["status"], ["payments", "proposals"]), [
    "status",
  ]);
  assert.deepEqual(
    toggleScope(["status", "proposals"], ["status"], "proposals", true),
    ["status", "proposals"],
  );
  assert.deepEqual(
    toggleScope(
      ["status", "proposals"],
      ["status", "proposals"],
      "status",
      false,
    ),
    ["status", "proposals"],
  );
  assert.deepEqual(toggleScope(["status"], ["status"], "payments", true), [
    "status",
  ]);
});

test("duration is capped by 30 days and by mandate expiry", () => {
  assert.equal(durationCap(inDays(90), NOW), 30);
  assert.equal(durationCap(inDays(10), NOW), 10);
  assert.equal(durationCap(String(Number(inDays(2)) - 120), NOW), 1);
  assert.equal(durationCap(String(Math.floor(NOW / 1000) + 3600), NOW), 0);
  assert.equal(durationCap(String(Math.floor(NOW / 1000) - 5), NOW), 0);
  assert.equal(durationCap("nope", NOW), 0);
  assert.equal(durationCap(undefined, NOW), 0);
  assert.equal(clampDays("45", 30), 30);
  assert.equal(clampDays("0", 30), 1);
  assert.equal(clampDays("-3", 30), 1);
  assert.equal(clampDays("abc", 30), 0);
  assert.equal(clampDays("5", 0), 0);
  assert.equal(clampDays("12.9", 30), 12);
});

test("state classification", () => {
  assert.equal(
    classifyConnectState({ vault: null, agents: null, signer: SIGNER }).kind,
    "no-vault",
  );
  assert.equal(
    classifyConnectState({
      vault: { vault: vault.vault, source: "legacy" },
      agents: { mandates: [mandate()] },
      signer: SIGNER,
    }).kind,
    "legacy",
  );
  assert.equal(
    classifyConnectState({ vault, agents: null, signer: SIGNER }).kind,
    "loading",
  );
  assert.equal(classify({ mandates: [] }).kind, "no-agent");
  assert.equal(
    classify({ mandates: [mandate({ revoked: true, active: false })] }).kind,
    "no-agent",
  );
  assert.equal(classify({ mandates: [mandate()] }).kind, "ready");
  assert.equal(
    classify({
      mandates: [mandate({ signer: SIGNER.toUpperCase().replace("0X", "0x") })],
    }).kind,
    "ready",
  );
  assert.equal(
    classify({ mandates: [mandate({ signer: "0x" + "cd".repeat(20) })] }).kind,
    "different-signer",
  );
  assert.equal(
    classify({ mandates: [mandate({ selected: false })] }).kind,
    "not-selected",
  );
  assert.equal(
    classify({ mandates: [mandate(), mandate({ agentId: "8" })] }).kind,
    "blocked",
  );
  assert.equal(
    classify({ mandates: [mandate()], blocked: true, blockedReason: "x" }).kind,
    "blocked",
  );
  assert.equal(classify({ mandates: [], complete: false }).kind, "blocked");
  assert.equal(classify({ mandates: [], truncated: true }).kind, "blocked");
  assert.equal(
    classify({ mandates: [mandate({ expiresAt: inDays(0) })] }).kind,
    "mandate-expiring",
  );
  // Without a signer nothing matches.
  assert.equal(
    classify({ mandates: [mandate()] }, { signer: undefined }).kind,
    "different-signer",
  );
});

test("lookup, attempt and decision helpers", () => {
  assert.equal(lookupOutcome(404), "unavailable-or-unknown");
  assert.equal(lookupOutcome(401), "signed-out");
  assert.equal(lookupOutcome(429), "rate-limited");
  assert.equal(lookupOutcome(500), "error");
  const future = new Date(NOW + 60_000).toISOString();
  const past = new Date(NOW - 60_000).toISOString();
  assert.equal(
    attemptIsOpen({ status: "pending", expiresAt: future }, NOW),
    true,
  );
  assert.equal(
    attemptIsOpen({ status: "pending", expiresAt: past }, NOW),
    false,
  );
  assert.equal(
    attemptIsOpen({ status: "approved", expiresAt: future }, NOW),
    false,
  );
  assert.equal(attemptIsOpen(null, NOW), false);
  assert.deepEqual(
    decisionBody({
      attemptId: "a",
      decision: "approve",
      vault: "v",
      scopes: ["status"],
      days: 3,
    }),
    {
      attemptId: "a",
      decision: "approve",
      vault: "v",
      scopes: ["status"],
      days: 3,
    },
  );
  assert.deepEqual(
    decisionBody({
      attemptId: "a",
      decision: "deny",
      vault: "v",
      scopes: ["status"],
      days: 3,
    }),
    { attemptId: "a", decision: "deny" },
  );
});
