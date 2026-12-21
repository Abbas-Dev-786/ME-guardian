import assert from "node:assert/strict";
import test from "node:test";
import {
  connectedAgents,
  deviceLabel,
  formatUtc,
} from "../web/app/owner/connected-agents.mjs";

const row = (over) => ({
  credentialId: "id",
  agentId: "1",
  scopes: ["payments", "status"],
  label: "MCP Work laptop",
  createdAt: "2026-01-02T03:04:05.000Z",
  expiresAt: "2026-01-09T03:04:05.000Z",
  lastUsedAt: null,
  state: "active",
  ...over,
});

test("keeps only MCP-labelled credentials", () => {
  const out = connectedAgents([
    row({ credentialId: "a" }),
    row({ credentialId: "b", label: "invoice bot" }),
    row({ credentialId: "c", label: null }),
    row({ credentialId: "d", label: "MCP " }),
    row({ credentialId: "e", label: "MCPX box" }),
  ]);
  assert.deepEqual(
    out.map((r) => r.credentialId),
    ["a"],
  );
});

test("formats device label and dates", () => {
  assert.equal(deviceLabel(row()), "Work laptop");
  assert.equal(formatUtc("2026-01-02T03:04:05.000Z"), "2026-01-02 03:04 UTC");
  assert.equal(formatUtc(null), "");
  assert.equal(formatUtc("nope"), "");
  const [r] = connectedAgents([
    row({ lastUsedAt: "2026-01-03T10:00:00.000Z" }),
  ]);
  assert.equal(r.created, "2026-01-02 03:04 UTC");
  assert.equal(r.expires, "2026-01-09 03:04 UTC");
  assert.equal(r.lastUsed, "2026-01-03 10:00 UTC");
  assert.deepEqual(r.scopes, ["payments", "status"]);
  assert.equal(connectedAgents([row()])[0].lastUsed, "Not used yet");
});

test("sorts active, expired, revoked, newest first within a state", () => {
  const out = connectedAgents([
    row({ credentialId: "rev", state: "revoked" }),
    row({ credentialId: "old", createdAt: "2026-01-01T00:00:00.000Z" }),
    row({ credentialId: "exp", state: "expired" }),
    row({ credentialId: "new", createdAt: "2026-01-05T00:00:00.000Z" }),
  ]);
  assert.deepEqual(
    out.map((r) => r.credentialId),
    ["new", "old", "exp", "rev"],
  );
  assert.deepEqual(
    out.map((r) => r.canRevoke),
    [true, true, false, false],
  );
});

test("tolerates bad input", () => {
  assert.deepEqual(connectedAgents(undefined), []);
  assert.deepEqual(connectedAgents([null, {}]), []);
  assert.deepEqual(connectedAgents([row({ scopes: null })])[0].scopes, []);
});
