import test from "node:test";
import assert from "node:assert/strict";
import { openD1JobStore } from "../web/server/payments/cloudflare-job-store.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";

async function jobsDb(t) {
  return (await openTestD1(t, { database: "jobs" })).db;
}

test("payment jobs return the original record for an identical operation retry", async (t) => {
  const store = openD1JobStore(await jobsDb(t));
  const input = {
    owner,
    chainId: 400,
    vault,
    operationId: "op-1",
    input: { documentText: "invoice" },
  };
  const first = await store.create(input);
  const retry = await store.create(input);
  assert.equal(retry.jobId, first.jobId);
  assert.equal(retry.status, "queued");
});

test("payment jobs reject reused operation IDs with changed inputs", async (t) => {
  const store = openD1JobStore(await jobsDb(t));
  const common = { owner, chainId: 400, vault, operationId: "op-1" };
  await store.create({ ...common, input: { documentText: "invoice A" } });
  await assert.rejects(
    store.create({ ...common, input: { documentText: "invoice B" } }),
    { code: "IDEMPOTENCY_CONFLICT" },
  );
});

test("payment jobs allow one retry to reclaim work after a worker restart", async (t) => {
  const db = await jobsDb(t);
  const store = openD1JobStore(db);
  const job = await store.create({
    owner,
    chainId: 400,
    vault,
    operationId: "restart-op",
    input: { documentText: "invoice" },
  });
  const claimedAt = Date.now();
  assert.equal(await store.claim(job.jobId, owner, { now: claimedAt }), true);
  // A restarted worker opens a new store over the same durable database.
  const restartedStore = openD1JobStore(db);
  assert.equal(
    await restartedStore.claim(job.jobId, owner, { now: claimedAt + 1 }),
    false,
  );
  assert.equal(
    await restartedStore.claim(job.jobId, owner, { now: claimedAt + 120_001 }),
    true,
  );
  assert.equal(
    await restartedStore.claim(job.jobId, owner, { now: claimedAt + 120_002 }),
    false,
  );
});

test("a job is visible only to its owner", async (t) => {
  const store = openD1JobStore(await jobsDb(t));
  const job = await store.create({
    owner,
    chainId: 400,
    vault,
    operationId: "owner-scope",
    input: { documentText: "invoice" },
  });
  assert.equal((await store.get({ jobId: job.jobId, owner })).jobId, job.jobId);
  assert.equal(
    await store.get({
      jobId: job.jobId,
      owner: "0x3333333333333333333333333333333333333333",
    }),
    null,
  );
});
