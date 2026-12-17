import assert from "node:assert/strict";
import test from "node:test";
import { openD1JobStore } from "../web/server/payments/cloudflare-job-store.mjs";
import { createJobsHandler } from "../web/services/jobs/handler.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const alice = "0x1111111111111111111111111111111111111111";
const bob = "0x2222222222222222222222222222222222222222";
const aliceVault = "0x3333333333333333333333333333333333333333";
const aliceSecond = "0x4444444444444444444444444444444444444444";
const bobVault = "0x5555555555555555555555555555555555555555";
const operationId = "11111111-1111-4111-8111-111111111111";
const proposalInput = {
  documentText: "Invoice 1",
  supplierDisplayId: "demo",
  currencyLabel: "MEC",
  decimals: 18,
};

test("payment jobs stay inside their owner and vault when one Worker serves many tenants", async (t) => {
  const { db } = await openTestD1(t, { database: "jobs" });
  const jobs = openD1JobStore(db);
  const handler = createJobsHandler({
    context: { chainId: 400, expectedOwner: null, deployment: null },
    jobs,
    propose: async () => ({ kind: "refused" }),
  });
  const create = (owner, vault, id = operationId) =>
    handler({
      action: "create",
      owner,
      chainId: 400,
      vault,
      operationId: id,
      proposalInput,
    });

  const a = await create(alice, aliceVault);
  const b = await create(bob, bobVault);
  // The same operation ID in two vaults makes two separate jobs.
  assert.notEqual(a.jobId, b.jobId);
  const a2 = await create(alice, aliceSecond);
  assert.notEqual(a.jobId, a2.jobId);

  const get = (owner, jobId, vault) =>
    handler({ action: "get", owner, jobId, vault });
  assert.equal((await get(alice, a.jobId, aliceVault)).jobId, a.jobId);
  // Another owner, or the same owner in another vault, finds nothing.
  assert.equal(await get(bob, a.jobId, bobVault), null);
  assert.equal(await get(bob, a.jobId, aliceVault), null);
  assert.equal(await get(alice, a.jobId, aliceSecond), null);

  const attach = (owner, jobId, vault) =>
    handler({
      action: "attach-payment",
      owner,
      jobId,
      vault,
      paymentOperationId: "22222222-2222-4222-8222-222222222222",
    });
  assert.deepEqual(await attach(bob, a.jobId, bobVault), { attached: false });
  assert.deepEqual(await attach(alice, a.jobId, aliceSecond), {
    attached: false,
  });
  assert.deepEqual(await attach(alice, a.jobId, aliceVault), {
    attached: true,
  });

  // Authority fields must be well formed, and a chain mismatch is refused.
  await assert.rejects(
    handler({
      action: "create",
      owner: "not-an-address",
      chainId: 400,
      vault: aliceVault,
      operationId,
      proposalInput,
    }),
    /authority mismatch/,
  );
  await assert.rejects(
    handler({
      action: "create",
      owner: alice,
      chainId: 1,
      vault: aliceVault,
      operationId,
      proposalInput,
    }),
    /authority mismatch/,
  );
});

test("a pinned jobs deployment still serves only its own owner and vault", async (t) => {
  const { db } = await openTestD1(t, { database: "jobs" });
  const handler = createJobsHandler({
    context: {
      chainId: 400,
      expectedOwner: alice,
      deployment: { vault: aliceVault },
    },
    jobs: openD1JobStore(db),
    propose: async () => ({ kind: "refused" }),
  });
  await assert.rejects(
    handler({
      action: "create",
      owner: bob,
      chainId: 400,
      vault: bobVault,
      operationId,
      proposalInput,
    }),
    /authority mismatch/,
  );
});

test("each owner gets a daily number of model jobs; retries do not count", async (t) => {
  const { db } = await openTestD1(t, { database: "jobs" });
  const handler = createJobsHandler({
    context: {
      chainId: 400,
      expectedOwner: null,
      deployment: null,
      modelJobsPerDay: 2,
    },
    jobs: openD1JobStore(db),
    propose: async () => ({ kind: "refused" }),
  });
  const create = (owner, id) =>
    handler({
      action: "create",
      owner,
      chainId: 400,
      vault: aliceVault,
      operationId: id,
      proposalInput,
    });
  const first = await create(alice, "11111111-1111-4111-8111-000000000001");
  await create(alice, "11111111-1111-4111-8111-000000000002");
  await assert.rejects(
    create(alice, "11111111-1111-4111-8111-000000000003"),
    (e) => e.statusCode === 429,
  );
  // A retry of an existing job is answered, not counted.
  assert.equal(
    (await create(alice, "11111111-1111-4111-8111-000000000001")).jobId,
    first.jobId,
  );
  // Another owner has their own budget.
  assert.ok((await create(bob, "11111111-1111-4111-8111-000000000004")).jobId);
});

test("parallel model job requests cannot pass the daily caps", async (t) => {
  const { db } = await openTestD1(t, { database: "jobs" });
  const handler = createJobsHandler({
    context: {
      chainId: 400,
      expectedOwner: null,
      deployment: null,
      modelJobsPerDay: 3,
      modelJobsGlobalPerDay: 4,
    },
    jobs: openD1JobStore(db),
    propose: async () => ({ kind: "refused" }),
  });
  const create = (owner, n) =>
    handler({
      action: "create",
      owner,
      chainId: 400,
      vault: aliceVault,
      operationId: `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`,
      proposalInput,
    });
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, n) => create(alice, n)),
  );
  assert.equal(
    results.filter((r) => r.status === "fulfilled").length,
    3,
    "owner cap holds under concurrency",
  );
  assert.ok(
    results
      .filter((r) => r.status === "rejected")
      .every((r) => r.reason.statusCode === 429),
  );
  // The global cap applies across owners.
  assert.ok((await create(bob, 100)).jobId);
  await assert.rejects(create(bob, 101), (e) => e.statusCode === 429);
});
