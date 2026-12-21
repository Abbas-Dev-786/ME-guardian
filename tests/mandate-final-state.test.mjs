import assert from "node:assert/strict";
import test from "node:test";
import {
  activeOf,
  currentMandates,
  requireOnlyActive,
} from "../web/server/vaults/mandates.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const chainId = 31337;
const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const signer = "0x3333333333333333333333333333333333333333";
const passportRegistry = "0x4444444444444444444444444444444444444444";
const other = "0x5555555555555555555555555555555555555555";
const identityRegistry = "0x6666666666666666666666666666666666666666";
const issuerId = `0x${"77".repeat(32)}`;

// A chain where the vault has `count` mandates enrolled at block 1. Agent
// `revokedAt[id]` is the block its revocation landed in; `expiresAt[id]`
// overrides the default expiry. Block n has timestamp 1000 + n.
function chain({ count, revokedAt = {}, expiresAt = {}, head = 50n }) {
  const state = { head, getMandate: 0, vaults: {} };
  const timestamp = (number) => 1000n + number;
  state.client = {
    getBlockNumber: async () => state.head,
    getBlock: async ({ blockNumber } = {}) => {
      const number = blockNumber ?? state.head;
      return {
        number,
        hash: `0x${number.toString(16).padStart(64, "0")}`,
        timestamp: timestamp(number),
      };
    },
    getLogs: async ({ fromBlock }) =>
      fromBlock > 1n
        ? []
        : Array.from({ length: count }, (_, i) => ({
            removed: false,
            blockNumber: 1n,
            args: { agentId: BigInt(i + 1), owner, vault, signer },
          })),
    readContract: async ({ functionName, args, blockNumber }) => {
      if (functionName === "owner") return owner;
      if (functionName === "frozen") return false;
      if (functionName === "identityRegistry") return identityRegistry;
      if (functionName === "isEpochQuarantined") return false;
      assert.equal(functionName, "getMandate");
      state.getMandate += 1;
      const id = Number(args[0]);
      return {
        owner,
        vault: state.vaults[id] ?? vault,
        signer,
        expiresAt: expiresAt[id] ?? 10n ** 9n,
        revoked: revokedAt[id] !== undefined && blockNumber >= revokedAt[id],
        issuerId,
        epoch: 1n,
      };
    },
  };
  return state;
}

const read = (db, state, options = {}) =>
  currentMandates({
    client: state.client,
    db,
    chainId,
    passportRegistry,
    vault,
    fromBlock: 0,
    confirmations: 3,
    ...options,
  });

const finalRows = async (db) =>
  (
    await db
      .prepare(
        "SELECT count(*) AS n FROM vault_agents WHERE final_state IS NOT NULL",
      )
      .first()
  ).n;

// Agents 1 to 100 revoked at block 10, agent 101 active.
const revokedBelow101 = () =>
  Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i + 1, 10n]));

test("confirmed revocations stop counting toward the bound", async (t) => {
  const { db } = await openTestD1(t);
  const state = chain({ count: 101, revokedAt: revokedBelow101() });
  const first = await read(db, state);
  // Agent 1 is left out of the first read, so this one still fails closed.
  assert.equal(first.truncated, true);
  assert.throws(() => requireOnlyActive(first, "101"), /more agent mandates/);
  // Agents 2 to 100 were seen revoked at block 48 (50 - 3 + 1) too.
  assert.equal(await finalRows(db), 99);

  const second = await read(db, state);
  assert.equal(second.truncated, false);
  assert.equal(second.complete, true);
  assert.equal(second.mandates.length, 101);
  assert.deepEqual(
    activeOf(second.mandates).map((m) => m.agentId),
    ["101"],
  );
  assert.doesNotThrow(() => requireOnlyActive(second, "101"));
  assert.doesNotThrow(() => requireOnlyActive(second.mandates, "101"));
  assert.equal(await finalRows(db), 100);
  const row = await db
    .prepare(
      "SELECT final_state, final_block, mandate_owner, mandate_expires_at FROM vault_agents WHERE agent_id = '1'",
    )
    .first();
  assert.deepEqual(row, {
    final_state: "revoked",
    final_block: 48,
    mandate_owner: owner,
    mandate_expires_at: String(10n ** 9n),
  });
});

test("a revocation above the confirmed block is not cached", async (t) => {
  const { db } = await openTestD1(t);
  // Revoked at block 49: seen at the head (50), not at the confirmed block 48.
  const revokedAt = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [i + 1, 49n]),
  );
  const state = chain({ count: 101, revokedAt });
  const first = await read(db, state);
  assert.equal(first.truncated, true);
  // Every listed revoked row was read again at block 48 and is still open.
  assert.equal(state.getMandate, 100 + 99);
  assert.equal(await finalRows(db), 0);
  assert.equal(first.mandates.find((m) => m.agentId === "2").revoked, true);
  const second = await read(db, state);
  assert.equal(second.truncated, true);
  assert.throws(() => requireOnlyActive(second, "101"), /more agent mandates/);

  // Once block 49 is 3 deep (head 51), the revocations become final.
  state.head = 51n;
  await read(db, state);
  assert.equal(await finalRows(db), 99);
  const settled = await read(db, state);
  assert.equal(settled.truncated, false);
  assert.doesNotThrow(() => requireOnlyActive(settled, "101"));
});

test("a final row is listed from the cache without a chain read", async (t) => {
  const { db } = await openTestD1(t);
  // Agent 1 revoked, agent 2 expired at block 20 (timestamp 1020), agent 3
  // active.
  const state = chain({
    count: 3,
    revokedAt: { 1: 5n },
    expiresAt: { 2: 1020n },
  });
  await read(db, state);
  assert.equal(await finalRows(db), 2);
  state.getMandate = 0;
  const again = await read(db, state);
  // Only agent 3 is read from the chain.
  assert.equal(state.getMandate, 1);
  assert.deepEqual(
    again.mandates.map((m) => [m.agentId, m.revoked, m.expired, m.active]),
    [
      ["1", true, false, false],
      ["2", false, true, false],
      ["3", false, false, true],
    ],
  );
  const cached = again.mandates[0];
  assert.equal(cached.owner, owner);
  assert.equal(cached.signer, signer);
  assert.equal(cached.expiresAt, String(10n ** 9n));
  assert.doesNotThrow(() => requireOnlyActive(again, "3"));
});

test("an expiry not yet at the confirmed block is not cached", async (t) => {
  const { db } = await openTestD1(t);
  // Expires at timestamp 1049: expired at the head (1050), not at block 48.
  const state = chain({ count: 2, expiresAt: { 1: 1049n } });
  const result = await read(db, state);
  assert.equal(result.mandates[0].expired, true);
  assert.equal(await finalRows(db), 0);
  state.head = 51n;
  await read(db, state);
  assert.equal(await finalRows(db), 1);
});

test("final rows are bounded but do not make the list incomplete", async (t) => {
  const { db } = await openTestD1(t);
  const state = chain({
    count: 6,
    revokedAt: { 1: 5n, 2: 5n, 3: 5n, 4: 5n, 5: 5n },
  });
  // Each read lists the open agent 6 and finalizes the next revoked one.
  for (let i = 0; i < 5; i++) await read(db, state, { maxMandates: 2 });
  assert.equal(await finalRows(db), 5);
  const result = await read(db, state, { maxMandates: 2 });
  assert.equal(result.truncated, false);
  assert.equal(result.complete, true);
  // The two most recent final rows and the open one.
  assert.deepEqual(
    result.mandates.map((m) => m.agentId),
    ["4", "5", "6"],
  );
  assert.doesNotThrow(() => requireOnlyActive(result, "6"));
});

test("an owner mismatch is never final, and reorganized rows are still removed", async (t) => {
  const { db } = await openTestD1(t);
  const state = chain({ count: 2 });
  const base = state.client.readContract;
  // Agent 1's mandate now names another owner; agent 2's belongs to another
  // vault (its enrollment was reorganized away).
  state.client.readContract = async (call) => {
    const value = await base(call);
    if (call.functionName !== "getMandate") return value;
    if (call.args[0] === 1n) return { ...value, owner: other };
    if (call.args[0] === 2n) return { ...value, vault: other };
    return value;
  };
  const result = await read(db, state);
  assert.deepEqual(
    result.mandates.map((m) => [m.agentId, m.active]),
    [["1", false]],
  );
  assert.equal(await finalRows(db), 0);
  const { n } = await db
    .prepare("SELECT count(*) AS n FROM vault_agents")
    .first();
  assert.equal(n, 1);
});
