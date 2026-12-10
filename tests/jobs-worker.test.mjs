import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { openJobStore } from "../web/server/payments/job-store.mjs";
import { startWorker } from "../web/server/payments/worker-http.mjs";
import { createJobsHandler } from "../web/services/jobs/handler.mjs";

const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const token = "worker-test-token-that-is-long-enough-to-pass-validation";

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

function post(port, payload) {
  return fetch(`http://127.0.0.1:${port}/jobs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

test("concurrent identical worker retries share one job and one model call", async () => {
  const db = new DatabaseSync(":memory:");
  const jobs = openJobStore(db);
  let markModelStarted;
  const enteredModel = new Promise((resolve) => {
    markModelStarted = resolve;
  });
  let finishModel;
  const modelResult = new Promise((resolve) => {
    finishModel = resolve;
  });
  let modelCalls = 0;
  const handler = createJobsHandler({
    context: {
      expectedOwner: owner,
      chainId: 400,
      deployment: { vault },
    },
    jobs,
    propose: async () => {
      modelCalls += 1;
      markModelStarted();
      return modelResult;
    },
  });
  const port = await freePort();
  const worker = startWorker({
    role: "jobs",
    port,
    token,
    handler,
  });

  try {
    const request = {
      action: "create",
      owner,
      chainId: 400,
      vault,
      operationId: "b88e0404-58ae-4d67-8323-1481904206e1",
      proposalInput: {
        documentText: "invoice text",
        supplierDisplayId: "supplier-1",
        currencyLabel: "MEC",
        decimals: 18,
      },
    };
    const firstResponsePromise = post(port, request);
    await enteredModel;
    const concurrentResponse = await post(port, request);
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

    const retryResponse = await post(port, request);
    const retryJob = await retryResponse.json();
    assert.equal(retryJob.jobId, firstJob.jobId);
    assert.equal(retryJob.status, "proposal-ready");
    assert.equal(modelCalls, 1);

    const conflictResponse = await post(port, {
      ...request,
      proposalInput: {
        ...request.proposalInput,
        documentText: "changed invoice",
      },
    });
    assert.equal(conflictResponse.status, 409);
    assert.equal(modelCalls, 1);
  } finally {
    await new Promise((resolve) => worker.close(resolve));
    db.close();
  }
});

test("worker rejects mismatched authority before invoking the model", async () => {
  const db = new DatabaseSync(":memory:");
  const jobs = openJobStore(db);
  let modelCalls = 0;
  const handler = createJobsHandler({
    context: {
      expectedOwner: owner,
      chainId: 400,
      deployment: { vault },
    },
    jobs,
    propose: async () => {
      modelCalls += 1;
      return { kind: "refused" };
    },
  });
  const port = await freePort();
  const worker = startWorker({ role: "jobs", port, token, handler });

  try {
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
      const response = await post(port, {
        action: "create",
        ...authority,
        operationId: `authority-case-${index}`,
        proposalInput: {
          documentText: "invoice text",
          supplierDisplayId: "supplier-1",
          currencyLabel: "MEC",
          decimals: 18,
        },
      });
      assert.equal(response.status, 403);
    }
    assert.equal(modelCalls, 0);
  } finally {
    await new Promise((resolve) => worker.close(resolve));
    db.close();
  }
});

test("worker persists a Groq 413 as a request-too-large result", async () => {
  const db = new DatabaseSync(":memory:");
  const jobs = openJobStore(db);
  const handler = createJobsHandler({
    context: {
      expectedOwner: owner,
      chainId: 400,
      deployment: { vault },
    },
    jobs,
    propose: async () => ({
      kind: "provider_request_too_large",
      providerStatusCode: 413,
    }),
  });

  try {
    const result = await handler({
      action: "create",
      owner,
      chainId: 400,
      vault,
      operationId: "groq-413-case",
      proposalInput: {
        documentText: "invoice text",
        supplierDisplayId: "supplier-1",
        currencyLabel: "MEC",
        decimals: 18,
      },
    });
    assert.equal(result.status, "provider-request-too-large");
    assert.equal(result.model.kind, "provider_request_too_large");
  } finally {
    db.close();
  }
});

test("worker persists the local invoice-budget rejection state", async () => {
  const db = new DatabaseSync(":memory:");
  const jobs = openJobStore(db);
  let modelCalls = 0;
  const handler = createJobsHandler({
    context: {
      expectedOwner: owner,
      chainId: 400,
      deployment: { vault },
    },
    jobs,
    propose: async () => {
      modelCalls += 1;
      return { kind: "request_too_large" };
    },
  });

  try {
    const result = await handler({
      action: "create",
      owner,
      chainId: 400,
      vault,
      operationId: "local-size-budget-case",
      proposalInput: {
        documentText: "oversized serialized invoice",
        supplierDisplayId: "supplier-1",
        currencyLabel: "MEC",
        decimals: 18,
      },
    });
    assert.equal(result.status, "request-too-large");
    assert.equal(result.model.kind, "request_too_large");
    assert.equal(modelCalls, 1);
  } finally {
    db.close();
  }
});
