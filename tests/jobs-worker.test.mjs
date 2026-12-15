import test from "node:test";
import assert from "node:assert/strict";
import { createJobsWorker } from "../web/cloudflare/payment-jobs-worker.mjs";
import { openD1JobStore } from "../web/server/payments/cloudflare-job-store.mjs";
import { createJobsHandler } from "../web/services/jobs/handler.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const token = "worker-test-token-that-is-long-enough-to-pass-validation";
const deployment = JSON.stringify({
  chainId: 400,
  identityRegistry: "0x5555555555555555555555555555555555555555",
  passportRegistry: "0x6666666666666666666666666666666666666666",
  vault,
});
const proposalInput = {
  documentText: "invoice text",
  supplierDisplayId: "supplier-1",
  currencyLabel: "MEC",
  decimals: 18,
};

async function hostedWorker(t, propose) {
  const { db } = await openTestD1(t, { database: "jobs" });
  const worker = createJobsWorker({ propose });
  const env = {
    GUARDIAN_JOBS_SERVICE_TOKEN: token,
    EXPECTED_EVM_CHAIN_ID: "400",
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_DEPLOYMENT_JSON: deployment,
    GUARDIAN_JOBS_DB: db,
    GROQ_API_KEY: "test-key",
  };
  return (payload) =>
    worker.fetch(
      new Request("https://jobs/jobs", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      env,
    );
}

async function handler(t, propose) {
  const { db } = await openTestD1(t, { database: "jobs" });
  return createJobsHandler({
    context: { expectedOwner: owner, chainId: 400, deployment: { vault } },
    jobs: openD1JobStore(db),
    propose,
  });
}

test("concurrent identical worker retries share one job and one model call", async (t) => {
  let markModelStarted;
  const enteredModel = new Promise((resolve) => {
    markModelStarted = resolve;
  });
  let finishModel;
  const modelResult = new Promise((resolve) => {
    finishModel = resolve;
  });
  let modelCalls = 0;
  const post = await hostedWorker(t, async () => {
    modelCalls += 1;
    markModelStarted();
    return modelResult;
  });
  const request = {
    action: "create",
    owner,
    chainId: 400,
    vault,
    operationId: "b88e0404-58ae-4d67-8323-1481904206e1",
    proposalInput,
  };
  const firstResponsePromise = post(request);
  await enteredModel;
  const concurrentResponse = await post(request);
  const concurrentJob = await concurrentResponse.json();
  assert.equal(concurrentResponse.status, 200);
  assert.equal(concurrentJob.status, "processing");

  finishModel({
    kind: "proposal",
    proposal: {
      payeeId: `0x${"3".repeat(64)}`,
      proposedRecipient: "0x4444444444444444444444444444444444444444",
      amount: "0.0001",
      purpose: "Equipment maintenance",
    },
  });
  const firstResponse = await firstResponsePromise;
  const firstJob = await firstResponse.json();
  assert.equal(firstResponse.status, 200);
  assert.equal(firstJob.status, "proposal-ready");
  assert.equal(firstJob.jobId, concurrentJob.jobId);
  assert.equal(modelCalls, 1);

  const retryJob = await (await post(request)).json();
  assert.equal(retryJob.jobId, firstJob.jobId);
  assert.equal(retryJob.status, "proposal-ready");
  assert.equal(modelCalls, 1);

  const conflictResponse = await post({
    ...request,
    proposalInput: { ...proposalInput, documentText: "changed invoice" },
  });
  assert.equal(conflictResponse.status, 409);
  assert.equal(modelCalls, 1);
});

test("worker rejects mismatched authority before invoking the model", async (t) => {
  let modelCalls = 0;
  const post = await hostedWorker(t, async () => {
    modelCalls += 1;
    return { kind: "refused" };
  });
  const cases = [
    {
      owner: "0x3333333333333333333333333333333333333333",
      chainId: 400,
      vault,
    },
    { owner, chainId: 1, vault },
    {
      owner,
      chainId: 400,
      vault: "0x4444444444444444444444444444444444444444",
    },
  ];
  for (const [index, authority] of cases.entries()) {
    const response = await post({
      action: "create",
      ...authority,
      operationId: `authority-case-${index}`,
      proposalInput,
    });
    assert.equal(response.status, 403);
  }
  assert.equal(modelCalls, 0);
});

test("worker persists a Groq 413 as a request-too-large result", async (t) => {
  const handle = await handler(t, async () => ({
    kind: "provider_request_too_large",
    providerStatusCode: 413,
  }));
  const result = await handle({
    action: "create",
    owner,
    chainId: 400,
    vault,
    operationId: "groq-413-case",
    proposalInput,
  });
  assert.equal(result.status, "provider-request-too-large");
  assert.equal(result.model.kind, "provider_request_too_large");
});

test("worker persists the local invoice-budget rejection state", async (t) => {
  let modelCalls = 0;
  const handle = await handler(t, async () => {
    modelCalls += 1;
    return { kind: "request_too_large" };
  });
  const result = await handle({
    action: "create",
    owner,
    chainId: 400,
    vault,
    operationId: "local-size-budget-case",
    proposalInput: { ...proposalInput, documentText: "oversized invoice" },
  });
  assert.equal(result.status, "request-too-large");
  assert.equal(result.model.kind, "request_too_large");
  assert.equal(modelCalls, 1);
});
