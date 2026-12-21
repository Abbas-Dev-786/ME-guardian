import assert from "node:assert/strict";
import test from "node:test";
import {
  MandateConflict,
  activeOf,
  currentMandates,
  mandateAuthorization,
  requireEnrollmentAllowed,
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
const issuerA = `0x${"aa".repeat(32)}`;
const issuerB = `0x${"bb".repeat(32)}`;

// A chain at head 50 (timestamp 1050) where the vault has `count` mandates
// enrolled at block 1. `mandate[id]` overrides fields of agent `id`'s mandate.
// `frozenAt` is the first block the vault is frozen at; `quarantined` lists
// the quarantined "issuerId:epoch" pairs. Every read is recorded.
function chain({ count, mandate = {}, frozenAt, quarantined = [] }) {
  const head = 50n;
  const state = { calls: [] };
  state.client = {
    getBlockNumber: async () => head,
    getBlock: async ({ blockNumber } = {}) => {
      const number = blockNumber ?? head;
      return {
        number,
        hash: `0x${number.toString(16).padStart(64, "0")}`,
        timestamp: 1000n + number,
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
    readContract: async ({ address, functionName, args = [], blockNumber }) => {
      state.calls.push({ address, functionName, args, blockNumber });
      switch (functionName) {
        case "owner":
          return owner;
        case "frozen":
          return frozenAt !== undefined && blockNumber >= frozenAt;
        case "identityRegistry":
          return identityRegistry;
        case "isEpochQuarantined":
          assert.equal(address, identityRegistry);
          return quarantined.includes(`${args[0]}:${args[1]}`);
        case "getMandate":
          return {
            owner,
            vault,
            signer,
            expiresAt: 10n ** 9n,
            revoked: false,
            issuerId: issuerA,
            epoch: 1n,
            ...mandate[Number(args[0])],
          };
        default:
          throw new Error(`Unexpected read ${functionName}`);
      }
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
    confirmations: 1,
    ...options,
  });

const view = (result) =>
  result.mandates.map((m) => [
    m.agentId,
    m.active,
    m.quarantined,
    m.authorization,
    m.canPayNow,
  ]);

test("a frozen vault: mandates stay active but cannot pay", async (t) => {
  const { db } = await openTestD1(t);
  const state = chain({ count: 1, frozenAt: 0n });
  const result = await read(db, state);
  assert.equal(result.frozen, true);
  assert.deepEqual(view(result), [["1", true, false, "Frozen", false]]);
  // The one-active rules still count the frozen mandate: it pays again after
  // the unfreeze, so a second enrollment must not be allowed.
  assert.deepEqual(
    activeOf(result.mandates).map((m) => m.agentId),
    ["1"],
  );
  assert.doesNotThrow(() => requireOnlyActive(result, "1"));
  assert.throws(
    () => requireEnrollmentAllowed(result),
    (error) =>
      error instanceof MandateConflict &&
      /Agent 1 is active/.test(error.message),
  );
  assert.doesNotThrow(() => requireEnrollmentAllowed(result, "1"));
});

test("an unfrozen vault reports frozen false and Active", async (t) => {
  const { db } = await openTestD1(t);
  const result = await read(db, chain({ count: 1 }));
  assert.equal(result.frozen, false);
  assert.deepEqual(view(result), [["1", true, false, "Active", true]]);
});

test("a quarantined issuer epoch: the mandate is active but cannot pay", async (t) => {
  const { db } = await openTestD1(t);
  // Agents 1 and 3 share issuer A epoch 1 (quarantined); agent 2 uses issuer
  // B epoch 1, which is not.
  const state = chain({
    count: 3,
    mandate: { 2: { issuerId: issuerB } },
    quarantined: [`${issuerA}:1`],
  });
  const result = await read(db, state);
  assert.equal(result.frozen, false);
  assert.deepEqual(view(result), [
    ["1", true, true, "Quarantined", false],
    ["2", true, false, "Active", true],
    ["3", true, true, "Quarantined", false],
  ]);
  // All three still count as active for the one-active rules.
  assert.throws(
    () => requireOnlyActive(result, "2"),
    /3 active agent mandates/,
  );
  // Each issuer epoch and the registry address are read once.
  const count = (name) =>
    state.calls.filter((c) => c.functionName === name).length;
  assert.equal(count("isEpochQuarantined"), 2);
  assert.equal(count("identityRegistry"), 1);
});

test("every state is read at the same block", async (t) => {
  const { db } = await openTestD1(t);
  const state = chain({
    count: 2,
    frozenAt: 0n,
    quarantined: [`${issuerA}:1`],
  });
  const result = await read(db, state, { blockNumber: 40n });
  assert.equal(result.block.number, 40n);
  assert.ok(state.calls.length > 0);
  for (const call of state.calls)
    assert.equal(call.blockNumber, 40n, call.functionName);
  for (const name of [
    "owner",
    "frozen",
    "getMandate",
    "identityRegistry",
    "isEpochQuarantined",
  ])
    assert.ok(
      state.calls.some((c) => c.functionName === name),
      name,
    );
});

test("precedence follows the single-mandate verifier", async (t) => {
  const { db } = await openTestD1(t);
  // 1 revoked, 2 expired, 3 enrolled by another owner, 4 quarantined and
  // expired, 5 active. The vault is not frozen.
  const state = chain({
    count: 5,
    mandate: {
      1: { revoked: true },
      2: { expiresAt: 1010n },
      3: { owner: other },
      4: { expiresAt: 1010n, epoch: 2n },
    },
    quarantined: [`${issuerA}:2`],
  });
  const result = await read(db, state, { confirmations: 100 });
  assert.deepEqual(view(result), [
    ["1", false, false, "Revoked", false],
    ["2", false, false, "Expired", false],
    ["3", false, false, "OwnerChanged", false],
    ["4", false, true, "Quarantined", false],
    ["5", true, false, "Active", true],
  ]);

  // Frozen outranks everything but revocation.
  assert.equal(
    mandateAuthorization({
      revoked: true,
      frozen: true,
      quarantined: true,
      expired: true,
      ownerMatches: false,
    }),
    "Revoked",
  );
  assert.equal(
    mandateAuthorization({
      revoked: false,
      frozen: true,
      quarantined: true,
      expired: true,
      ownerMatches: false,
    }),
    "Frozen",
  );
  assert.equal(
    mandateAuthorization({
      revoked: false,
      frozen: false,
      quarantined: true,
      expired: true,
      ownerMatches: true,
    }),
    "Quarantined",
  );
  assert.equal(
    mandateAuthorization({
      revoked: false,
      frozen: false,
      quarantined: false,
      expired: true,
      ownerMatches: false,
    }),
    "Expired",
  );
  assert.equal(
    mandateAuthorization({
      revoked: false,
      frozen: false,
      quarantined: false,
      expired: false,
      ownerMatches: false,
    }),
    "OwnerChanged",
  );
});

test("final rows keep their cached state and are not read again", async (t) => {
  const { db } = await openTestD1(t);
  // Agent 1 revoked, agent 2 expired, agent 3 active; final at block 50.
  const state = chain({
    count: 3,
    mandate: { 1: { revoked: true }, 2: { expiresAt: 1010n } },
  });
  await read(db, state);
  const { n } = await db
    .prepare(
      "SELECT count(*) AS n FROM vault_agents WHERE final_state IS NOT NULL",
    )
    .first();
  assert.equal(n, 2);
  // Now the vault is frozen and issuer A epoch 1 is quarantined.
  const later = chain({
    count: 3,
    mandate: { 1: { revoked: true }, 2: { expiresAt: 1010n } },
    frozenAt: 0n,
    quarantined: [`${issuerA}:1`],
  });
  const result = await read(db, later);
  assert.equal(result.frozen, true);
  assert.deepEqual(view(result), [
    ["1", false, null, "Revoked", false],
    ["2", false, null, "Frozen", false],
    ["3", true, true, "Frozen", false],
  ]);
  // Only agent 3 is read from the chain.
  assert.deepEqual(
    later.calls
      .filter((c) => c.functionName === "getMandate")
      .map((c) => c.args[0]),
    [3n],
  );
});
