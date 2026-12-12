import assert from "node:assert/strict";
import test from "node:test";
import { createJobsWorker } from "../web/cloudflare/payment-jobs-worker.mjs";

const env = {
  GUARDIAN_ARENA_SERVICE_TOKEN:
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  GROQ_API_KEY: "model-key",
  GUARDIAN_ARENA_PAYEE_ID: "synthetic-team-payee",
  GUARDIAN_ARENA_CURRENCY_LABEL: "MEC",
  GUARDIAN_ARENA_ASSET_DECIMALS: "18",
};

test("arena model binding uses fixed synthetic scope and ignores caller authority", async () => {
  let proposalInput;
  const worker = createJobsWorker({
    propose: async (input) => {
      proposalInput = input;
      return { kind: "refused", usage: { totalTokens: 15 } };
    },
  });
  const response = await worker.fetch(
    new Request("https://guardian.internal/arena-proposal", {
      method: "POST",
      headers: {
        authorization:
          "Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        documentText: "synthetic invoice",
        chainId: 1,
        vault: "0x0000000000000000000000000000000000000001",
        rpcUrl: "https://attacker.invalid",
        signer: "attacker-key",
      }),
    }),
    env,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(proposalInput, {
    documentText: "synthetic invoice",
    supplierDisplayId: "synthetic-team-payee",
    currencyLabel: "MEC",
    decimals: 18,
  });
});

test("arena model binding rejects missing scope credentials and oversized text", async () => {
  let calls = 0;
  const worker = createJobsWorker({
    propose: async () => {
      calls++;
      return { kind: "refused" };
    },
  });
  const request = (
    body,
    token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ) =>
    new Request("https://guardian.internal/arena-proposal", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ documentText: body }),
    });

  assert.equal(
    (await worker.fetch(request("invoice", "wrong"), env)).status,
    401,
  );
  assert.equal(
    (await worker.fetch(request("x".repeat(3501)), env)).status,
    413,
  );
  assert.equal(calls, 0);
});
