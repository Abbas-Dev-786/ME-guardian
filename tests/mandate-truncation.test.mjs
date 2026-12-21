import assert from "node:assert/strict";
import test from "node:test";
import {
  MandateConflict,
  activeOf,
  currentMandates,
  requireEnrollmentAllowed,
  requireOnlyActive,
} from "../web/server/vaults/mandates.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const chainId = 31337;
const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const signer = "0x3333333333333333333333333333333333333333";
const passportRegistry = "0x4444444444444444444444444444444444444444";
const identityRegistry = "0x6666666666666666666666666666666666666666";
const issuerId = `0x${"77".repeat(32)}`;

// A chain where the vault has 101 enrolled mandates and only agents 1 and 101
// are active (the rest are revoked).
function chain() {
  const head = 50n;
  const reads = { getMandate: 0 };
  const client = {
    getBlockNumber: async () => head,
    getBlock: async () => ({
      number: head,
      hash: `0x${"11".repeat(32)}`,
      timestamp: 1000n,
    }),
    getLogs: async ({ fromBlock }) =>
      fromBlock > 1n
        ? []
        : Array.from({ length: 101 }, (_, i) => ({
            removed: false,
            blockNumber: 1n,
            args: { agentId: BigInt(i + 1), owner, vault, signer },
          })),
    readContract: async ({ functionName, args }) => {
      if (functionName === "owner") return owner;
      if (functionName === "frozen") return false;
      if (functionName === "identityRegistry") return identityRegistry;
      if (functionName === "isEpochQuarantined") return false;
      assert.equal(functionName, "getMandate");
      reads.getMandate += 1;
      const id = Number(args[0]);
      return {
        owner,
        vault,
        signer,
        expiresAt: 2000n,
        revoked: id !== 1 && id !== 101,
        issuerId,
        epoch: 1n,
      };
    },
  };
  return { client, reads };
}

async function list(t, maxMandates) {
  const { db } = await openTestD1(t);
  const { client, reads } = chain();
  const result = await currentMandates({
    client,
    db,
    chainId,
    passportRegistry,
    vault,
    fromBlock: 0,
    confirmations: 1,
    ...(maxMandates === undefined ? {} : { maxMandates }),
  });
  return { result, reads };
}

test("owner limit (100): a hidden active mandate fails closed", async (t) => {
  const { result, reads } = await list(t);
  // The per-request RPC bound holds: 100 mandates read, agent 1 left out.
  assert.equal(reads.getMandate, 100);
  assert.equal(result.mandates.length, 100);
  assert.equal(result.truncated, true);
  assert.equal(result.complete, false);
  assert.deepEqual(
    activeOf(result.mandates).map((m) => m.agentId),
    ["101"],
  );
  const tooMany = (error) =>
    error instanceof MandateConflict &&
    /more agent mandates enrolled than Guardian can check/.test(error.message);
  // Whole result, or only the array (as the claims route passes it).
  assert.throws(() => requireOnlyActive(result, "101"), tooMany);
  assert.throws(() => requireOnlyActive(result.mandates, "101"), tooMany);
  assert.throws(() => requireEnrollmentAllowed(result, "101"), tooMany);
  assert.throws(
    () => requireEnrollmentAllowed(result.mandates, "101"),
    tooMany,
  );
});

test("public limit (50): reports an incomplete list", async (t) => {
  const { result, reads } = await list(t, 50);
  assert.equal(reads.getMandate, 50);
  assert.equal(result.truncated, true);
  assert.equal(result.complete, false);
  assert.throws(() => requireOnlyActive(result, "101"), MandateConflict);
});

test("a full list finds both active mandates", async (t) => {
  const { result } = await list(t, 101);
  assert.equal(result.truncated, false);
  assert.equal(result.complete, true);
  assert.deepEqual(
    activeOf(result.mandates).map((m) => m.agentId),
    ["1", "101"],
  );
  assert.throws(
    () => requireOnlyActive(result, "101"),
    /2 active agent mandates/,
  );
  assert.throws(
    () => requireEnrollmentAllowed(result.mandates, "101"),
    /Revoke the extra/,
  );
});

test("exactly the bound is not truncated", async (t) => {
  const { db } = await openTestD1(t);
  const { client } = chain();
  // Every mandate stays open: no block is 51 deep at head 50, so the revoked
  // ones are not cached as final and all 101 count toward the bound.
  const result = await currentMandates({
    client,
    db,
    chainId,
    passportRegistry,
    vault,
    fromBlock: 0,
    confirmations: 51,
  });
  assert.equal(result.truncated, true);
  // With agent 1's row gone, exactly 100 are stored. `fromBlock` past the
  // head keeps the scan from storing it again.
  await db.prepare("DELETE FROM vault_agents WHERE agent_id = '1'").run();
  const again = await currentMandates({
    client,
    db,
    chainId,
    passportRegistry,
    vault,
    fromBlock: 51,
    confirmations: 51,
  });
  assert.equal(again.truncated, false);
  assert.equal(again.complete, true);
  assert.equal(again.mandates.length, 100);
  assert.doesNotThrow(() => requireOnlyActive(again, "101"));
});
