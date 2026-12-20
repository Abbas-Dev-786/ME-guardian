import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RETRY_AFTER_MS,
  MAX_JOB_ATTEMPTS,
  openD1JobStore,
} from "../web/server/payments/cloudflare-job-store.mjs";
import { createJobsHandler } from "../web/services/jobs/handler.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const proposalInput = {
  documentText: "invoice text",
  supplierDisplayId: "supplier-1",
  currencyLabel: "MEC",
  decimals: 18,
};
const proposal = {
  payeeId: `0x${"3".repeat(64)}`,
  proposedRecipient: "0x4444444444444444444444444444444444444444",
  amount: "0.0001",
  purpose: "Equipment maintenance",
};

// A handler over a real local D1 with a controllable clock. `results` is
// consumed one entry per provider call; the last entry repeats.
async function setup(t, results) {
  const { db } = await openTestD1(t, { database: "jobs" });
  const jobs = openD1JobStore(db);
  const state = { now: Date.now(), calls: 0 };
  const handle = createJobsHandler({
    context: { expectedOwner: owner, chainId: 400, deployment: { vault } },
    jobs,
    clock: () => state.now,
    propose: async () => {
      const result = results[Math.min(state.calls, results.length - 1)];
      state.calls += 1;
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const create = (operationId = "retry-op") =>
    handle({
      action: "create",
      owner,
      chainId: 400,
      vault,
      operationId,
      proposalInput,
    });
  return { db, jobs, state, create };
}

test("a rate-limited job is retried only after its retry-after elapses", async (t) => {
  const { state, create } = await setup(t, [
    { kind: "provider_rate_limited", retryAfterSeconds: 60 },
    { kind: "proposal", proposal },
  ]);
  const first = await create();
  assert.equal(state.calls, 1);
  assert.equal(first.status, "provider-rate-limited");
  assert.equal(first.model.retryAfterSeconds, 60);
  assert.equal(first.retryable, true);

  // The reviewer's case: retrying at once must not call the provider, and
  // the answer says how long is still left.
  state.now += 1_000;
  const early = await create();
  assert.equal(state.calls, 1);
  assert.equal(early.jobId, first.jobId);
  assert.equal(early.status, "provider-rate-limited");
  assert.equal(early.model.retryAfterSeconds, 59);

  // After the wait, the same operation calls the provider again.
  state.now += 60_000;
  const later = await create();
  assert.equal(state.calls, 2);
  assert.equal(later.jobId, first.jobId);
  assert.equal(later.status, "proposal-ready");
  assert.deepEqual(later.proposal, proposal);
  assert.equal(later.retryable, false);

  // A finished proposal is never sent to the provider again.
  state.now += 600_000;
  const again = await create();
  assert.equal(again.status, "proposal-ready");
  assert.equal(state.calls, 2);
});

test("without Retry-After a rate-limited job waits the default backoff", async (t) => {
  const { state, create } = await setup(t, [
    { kind: "provider_rate_limited" },
    { kind: "refused" },
  ]);
  const first = await create();
  assert.equal(first.status, "provider-rate-limited");
  assert.equal(first.model.retryAfterSeconds, DEFAULT_RETRY_AFTER_MS / 1000);
  state.now += DEFAULT_RETRY_AFTER_MS - 1_000;
  assert.equal((await create()).status, "provider-rate-limited");
  assert.equal(state.calls, 1);
  state.now += 1_000;
  assert.equal((await create()).status, "refused");
  assert.equal(state.calls, 2);
});

test("retries of one job are capped so they cannot spend the model budget", async (t) => {
  const { state, create } = await setup(t, [
    { kind: "provider_rate_limited", retryAfterSeconds: 1 },
  ]);
  let last;
  for (let index = 0; index < MAX_JOB_ATTEMPTS + 5; index += 1) {
    last = await create();
    state.now += 2_000;
  }
  assert.equal(state.calls, MAX_JOB_ATTEMPTS);
  assert.equal(last.status, "provider-rate-limited");
  assert.equal(last.attempts, MAX_JOB_ATTEMPTS);
  assert.equal(last.retryable, false);
  assert.equal(last.retryAt, null);
  // No countdown is offered once the same operation will not retry.
  assert.equal(last.model.retryAfterSeconds, undefined);
});

test("provider-unavailable and processing failures retry at once", async (t) => {
  const { state, create } = await setup(t, [
    { kind: "provider_unavailable" },
    new Error("model crashed"),
    { kind: "proposal", proposal },
  ]);
  assert.equal((await create()).status, "provider-unavailable");
  const failed = await create();
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "processing-failed");
  // The failed attempt does not keep the previous attempt's model result.
  assert.equal(failed.model, null);
  const ready = await create();
  assert.equal(ready.status, "proposal-ready");
  assert.equal(state.calls, 3);
});

test("final model outcomes are never re-claimed", async (t) => {
  for (const [kind, status] of [
    ["refused", "refused"],
    ["invalid_output", "invalid-output"],
    ["request_too_large", "request-too-large"],
    ["provider_request_too_large", "provider-request-too-large"],
  ]) {
    const { state, create } = await setup(t, [{ kind }]);
    assert.equal((await create()).status, status);
    state.now += 3_600_000;
    assert.equal((await create()).status, status);
    assert.equal(state.calls, 1, kind);
  }
});

test("a failed job linked to a payment, or a payment status, is not re-claimed", async (t) => {
  const { jobs, db } = await setup(t, [{ kind: "refused" }]);
  const linked = await jobs.create({
    owner,
    chainId: 400,
    vault,
    operationId: "linked",
    input: proposalInput,
  });
  await jobs.update(linked.jobId, owner, "failed", {
    errorCode: "processing-failed",
  });
  await jobs.attachPaymentOperation(
    linked.jobId,
    owner,
    "00000000-0000-4000-8000-000000000001",
  );
  assert.equal(await jobs.claim(linked.jobId, owner), false);

  const payment = await jobs.create({
    owner,
    chainId: 400,
    vault,
    operationId: "payment-failed",
    input: proposalInput,
  });
  // A payment-side failure has no processing-failed code.
  await jobs.update(payment.jobId, owner, "failed");
  assert.equal(await jobs.claim(payment.jobId, owner), false);
  for (const status of ["submitted", "held", "cancelled"]) {
    await db
      .prepare("UPDATE payment_jobs SET status=? WHERE job_id=?")
      .bind(status, payment.jobId)
      .run();
    assert.equal(
      await jobs.claim(payment.jobId, owner, { now: Date.now() + 3_600_000 }),
      false,
      status,
    );
  }
});

test("concurrent retries of a rate-limited job converge on one claimer", async (t) => {
  const { jobs } = await setup(t, [{ kind: "refused" }]);
  const job = await jobs.create({
    owner,
    chainId: 400,
    vault,
    operationId: "race",
    input: proposalInput,
  });
  const start = Date.now();
  assert.equal(await jobs.claim(job.jobId, owner, { now: start }), true);
  assert.equal(
    await jobs.update(job.jobId, owner, "provider-rate-limited", {
      result: { kind: "provider_rate_limited", retryAfterSeconds: 5 },
      leaseAt: start,
      now: start,
    }),
    true,
  );
  const due = start + 5_000;
  assert.equal(await jobs.claim(job.jobId, owner, { now: due - 1 }), false);
  const claims = await Promise.all(
    Array.from({ length: 8 }, () => jobs.claim(job.jobId, owner, { now: due })),
  );
  assert.equal(claims.filter(Boolean).length, 1);
  const read = await jobs.get({ jobId: job.jobId, owner });
  assert.equal(read.status, "processing");
  assert.equal(read.attempts, 2);
});

test("a rate-limited row from before the migration uses the default backoff", async (t) => {
  const { jobs, db } = await setup(t, [{ kind: "refused" }]);
  const job = await jobs.create({
    owner,
    chainId: 400,
    vault,
    operationId: "legacy",
    input: proposalInput,
  });
  const updatedAt = 1_000_000;
  await db
    .prepare(
      "UPDATE payment_jobs SET status='provider-rate-limited',retry_at=NULL,updated_at=? WHERE job_id=?",
    )
    .bind(updatedAt, job.jobId)
    .run();
  assert.equal(
    (await jobs.get({ jobId: job.jobId, owner })).retryAt,
    updatedAt + DEFAULT_RETRY_AFTER_MS,
  );
  assert.equal(
    await jobs.claim(job.jobId, owner, {
      now: updatedAt + DEFAULT_RETRY_AFTER_MS - 1,
    }),
    false,
  );
  assert.equal(
    await jobs.claim(job.jobId, owner, {
      now: updatedAt + DEFAULT_RETRY_AFTER_MS,
    }),
    true,
  );
});
