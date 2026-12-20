import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openD1JobStore } from "../web/server/payments/cloudflare-job-store.mjs";
import { createJobsWorker } from "../web/cloudflare/payment-jobs-worker.mjs";
import { callJobsBinding } from "../web/server/payments/jobs-binding.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const owner = "0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554";
const manifest = readFileSync(
  new URL("../deployments/live-me.json", import.meta.url),
  "utf8",
);
const vault = JSON.parse(manifest).vault;
const token = "t".repeat(48);
const proposalInput = {
  documentText: "Invoice GDN-2026-1209",
  supplierDisplayId: `0x${"3".repeat(64)}`,
  currencyLabel: "MEC",
  decimals: 18,
};

async function d1(t) {
  const { db } = await openTestD1(t, { database: "jobs" });
  return db;
}
function env(db, overrides = {}) {
  return {
    GUARDIAN_JOBS_SERVICE_TOKEN: token,
    EXPECTED_EVM_CHAIN_ID: "400",
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_DEPLOYMENT_JSON: manifest,
    GUARDIAN_JOBS_DB: db,
    GROQ_API_KEY: "test-key",
    GUARDIAN_MODEL_ID: "openai/gpt-oss-20b",
    ...overrides,
  };
}

const post = (body, auth = token) =>
  new Request("https://jobs/jobs", {
    method: "POST",
    headers: {
      authorization: `Bearer ${auth}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

const createBody = (operationId, input = proposalInput, who = owner) => ({
  action: "create",
  owner: who,
  chainId: 400,
  vault,
  operationId,
  proposalInput: input,
});

test("D1 job store keeps one job per operation and rejects changed input", async (t) => {
  const store = openD1JobStore(await d1(t));
  const key = { owner, chainId: 400, vault, operationId: "op-1" };
  const [a, b] = await Promise.all([
    store.create({ ...key, input: proposalInput }),
    store.create({ ...key, input: proposalInput }),
  ]);
  assert.equal(a.jobId, b.jobId);
  assert.equal(a.status, "queued");
  await assert.rejects(
    store.create({ ...key, input: { ...proposalInput, decimals: 6 } }),
    (error) => error.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("D1 job store leases a job once and reclaims it after the lease", async (t) => {
  const store = openD1JobStore(await d1(t));
  const job = await store.create({
    owner,
    chainId: 400,
    vault,
    operationId: "op-2",
    input: proposalInput,
  });
  const now = 1_000_000;
  assert.equal(await store.claim(job.jobId, owner, { now }), true);
  assert.equal(await store.claim(job.jobId, owner, { now: now + 1 }), false);
  assert.equal(
    await store.claim(job.jobId, owner, { now: now + 120_000 }),
    true,
  );
  await assert.rejects(store.update(job.jobId, owner, "not-a-status"));
});

test("D1 job store links payment operations without reading payment state", async (t) => {
  const db = await d1(t);
  const store = openD1JobStore(db);
  const job = await store.create({
    owner,
    chainId: 400,
    vault,
    operationId: "op-3",
    input: proposalInput,
  });
  const operationId = "00000000-0000-4000-8000-000000000003";
  assert.equal(
    await store.attachPaymentOperation(job.jobId, owner, operationId),
    true,
  );
  const read = await store.get({ jobId: job.jobId, owner });
  assert.equal(read.status, "queued");
  assert.equal(read.paymentOperationId, operationId);
});

test("jobs worker requires its service token and the jobs path", async (t) => {
  const worker = createJobsWorker({ propose: async () => assert.fail() });
  const db = await d1(t);
  assert.equal(
    (await worker.fetch(post(createBody("op-4"), "x".repeat(48)), env(db)))
      .status,
    401,
  );
  assert.equal(
    (
      await worker.fetch(
        new Request("https://jobs/other", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
        env(db),
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await worker.fetch(
        post(createBody("op-4")),
        env(db, { GROQ_API_KEY: "" }),
      )
    ).status,
    503,
  );
});

test("jobs worker proposes once per operation and enforces authority", async (t) => {
  let calls = 0;
  const proposal = {
    payeeId: proposalInput.supplierDisplayId,
    proposedRecipient: "0xD6678D08b2394dDDB3caC8e37757A5C84529c457",
    amount: "0.0001",
    purpose: "Monthly equipment maintenance",
  };
  const worker = createJobsWorker({
    propose: async () => {
      calls += 1;
      return { kind: "proposal", proposal };
    },
  });
  const environment = env(await d1(t));
  const first = await worker.fetch(post(createBody("op-5")), environment);
  assert.equal(first.status, 200);
  const created = await first.json();
  assert.equal(created.status, "proposal-ready");
  assert.deepEqual(created.proposal, proposal);

  const retry = await (
    await worker.fetch(post(createBody("op-5")), environment)
  ).json();
  assert.equal(retry.jobId, created.jobId);
  assert.equal(calls, 1);

  const read = await (
    await worker.fetch(
      post({ action: "get", owner, jobId: created.jobId }),
      environment,
    )
  ).json();
  assert.equal(read.status, "proposal-ready");

  assert.equal(
    (
      await worker.fetch(
        post(createBody("op-5", { ...proposalInput, decimals: 6 })),
        environment,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await worker.fetch(
        post(
          createBody(
            "op-6",
            proposalInput,
            "0x1111111111111111111111111111111111111111",
          ),
        ),
        environment,
      )
    ).status,
    403,
  );
  assert.equal(calls, 1);
});

test("app binding client sends the bearer token and keeps worker statuses", async () => {
  let seen;
  const binding = {
    async fetch(url, init) {
      seen = { url, init };
      return Response.json(
        { error: "jobs operation could not be completed" },
        {
          status: 409,
        },
      );
    },
  };
  await assert.rejects(
    callJobsBinding(binding, token, { action: "get" }),
    (error) => error.statusCode === 409,
  );
  assert.equal(seen.url, "https://jobs/jobs");
  assert.equal(seen.init.headers.authorization, `Bearer ${token}`);
  await assert.rejects(callJobsBinding(undefined, token, {}), /not configured/);
});

test("jobs worker reports configuration errors as unavailable and limits bytes", async (t) => {
  const worker = createJobsWorker({ propose: async () => assert.fail() });
  const db = await d1(t);
  assert.equal(
    (
      await worker.fetch(
        post(createBody("op-7")),
        env(db, { GUARDIAN_DEPLOYMENT_JSON: "" }),
      )
    ).status,
    503,
  );
  // 30,001 three-byte characters: under 90,000 characters, over 90,000 bytes.
  const oversized = createBody("op-8", {
    ...proposalInput,
    documentText: "\u20ac".repeat(30001),
  });
  const request = new Request("https://jobs/jobs", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(oversized),
  });
  assert.equal((await worker.fetch(request, env(db))).status, 413);
});

test("a completed job can be re-read without a model key but a new one cannot", async (t) => {
  let calls = 0;
  const worker = createJobsWorker({
    propose: async () => {
      calls += 1;
      return { kind: "refused" };
    },
  });
  const db = await d1(t);
  const done = await (
    await worker.fetch(post(createBody("op-9")), env(db))
  ).json();
  assert.equal(done.status, "refused");
  const keyless = env(db, { GROQ_API_KEY: "" });
  const retry = await worker.fetch(post(createBody("op-9")), keyless);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).jobId, done.jobId);
  assert.equal(
    (await worker.fetch(post(createBody("op-10")), keyless)).status,
    503,
  );
  assert.equal(calls, 1);
});

test("a claimer that lost its lease cannot overwrite the new holder's result", async (t) => {
  const store = openD1JobStore(await d1(t));
  const job = await store.create({
    owner,
    chainId: 400,
    vault,
    operationId: "lease-1",
    input: proposalInput,
  });
  const first = 1_000_000;
  const second = first + 121_000;
  assert.equal(await store.claim(job.jobId, owner, { now: first }), true);
  // The first model call stalls past the lease, so a second claimer takes over.
  assert.equal(await store.claim(job.jobId, owner, { now: second }), true);
  assert.equal(
    await store.update(job.jobId, owner, "refused", { leaseAt: first }),
    false,
  );
  assert.equal(
    await store.update(job.jobId, owner, "proposal-ready", { leaseAt: second }),
    true,
  );
  // The stale claimer still cannot write after the job has left processing.
  assert.equal(
    await store.update(job.jobId, owner, "failed", { leaseAt: second }),
    false,
  );
  assert.equal(
    (await store.get({ jobId: job.jobId, owner })).status,
    "proposal-ready",
  );
});

test("jobs worker retries a rate-limited operation once its wait has passed", async (t) => {
  const results = [
    { kind: "provider_rate_limited", retryAfterSeconds: 60 },
    { kind: "provider_rate_limited", retryAfterSeconds: 0 },
    { kind: "refused" },
  ];
  let calls = 0;
  const worker = createJobsWorker({ propose: async () => results[calls++] });
  const environment = env(await d1(t));
  const send = async (id) =>
    (await worker.fetch(post(createBody(id)), environment)).json();

  const limited = await send("op-retry-1");
  assert.equal(limited.status, "provider-rate-limited");
  const early = await send("op-retry-1");
  assert.equal(early.jobId, limited.jobId);
  assert.equal(early.status, "provider-rate-limited");
  assert.ok(early.model.retryAfterSeconds > 0);
  assert.equal(calls, 1);

  // A zero Retry-After allows the same operation to call the provider again.
  const second = await send("op-retry-2");
  assert.equal(second.status, "provider-rate-limited");
  const retried = await send("op-retry-2");
  assert.equal(retried.jobId, second.jobId);
  assert.equal(retried.status, "refused");
  assert.equal(calls, 3);
});
