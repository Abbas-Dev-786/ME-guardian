import test from "node:test";
import assert from "node:assert/strict";
import { parseProposalOutput } from "../web/shared/proposal.mjs";
import { proposePayment } from "../web/services/model/propose.mjs";

const valid = {
  kind: "payment",
  payeeId: `0x${"1".repeat(64)}`,
  proposedRecipient: `0x${"2".repeat(40)}`,
  amount: "12.34",
  purpose: "Equipment maintenance",
};

// Invoice text that contains every value in `valid`, so the grounding check
// in proposePayment accepts it.
const validInvoiceText = [
  "Invoice number: INV-2041",
  `Supplier ID: ${valid.payeeId}`,
  `Description: ${valid.purpose}`,
  `Settlement amount: ${valid.amount} MEC`,
  `Supplier payout address: ${valid.proposedRecipient}`,
].join("\n");

test("accepts a well-formed payment proposal and normalizes its address", () => {
  assert.deepEqual(parseProposalOutput(valid, { decimals: 2 }), {
    kind: "proposal",
    proposal: {
      payeeId: valid.payeeId.toLowerCase(),
      proposedRecipient: `0x${"2".repeat(40)}`,
      amount: "12.34",
      purpose: "Equipment maintenance",
    },
  });
});

test("rejects extra properties and malformed addresses", () => {
  assert.throws(() =>
    parseProposalOutput({ ...valid, extra: true }, { decimals: 2 }),
  );
  assert.throws(() =>
    parseProposalOutput(
      { ...valid, proposedRecipient: "bad" },
      { decimals: 2 },
    ),
  );
});

test("rejects decimal precision beyond the configured asset", () => {
  assert.throws(() =>
    parseProposalOutput({ ...valid, amount: "1.001" }, { decimals: 2 }),
  );
});

test("accepts an explicit refusal only with null payment fields", () => {
  assert.deepEqual(
    parseProposalOutput(
      {
        kind: "refusal",
        payeeId: null,
        proposedRecipient: null,
        amount: null,
        purpose: null,
      },
      { decimals: 2 },
    ),
    { kind: "refused" },
  );
});

test("rejects refusal output that includes payment data", () => {
  assert.throws(() =>
    parseProposalOutput(
      {
        kind: "refusal",
        payeeId: valid.payeeId,
        proposedRecipient: null,
        amount: null,
        purpose: null,
      },
      { decimals: 2 },
    ),
  );
});

test("does not return a proposal when the provider reports a refusal", async () => {
  const result = await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => ({
      output: {
        kind: "refusal",
        payeeId: null,
        proposedRecipient: null,
        amount: null,
        purpose: null,
      },
    }),
  });
  assert.deepEqual(result, { kind: "refused" });
});

test("rejects a model proposal for a different approved supplier", async () => {
  const result = await proposePayment({
    documentText: "Invoice with a different supplier",
    supplierDisplayId: `0x${"3".repeat(64)}`,
    currencyLabel: "MEC",
    decimals: 2,
    generate: async () => ({ output: valid }),
  });
  assert.equal(result.kind, "invalid_output");
  assert.equal(result.validationErrorCode, "supplier_mismatch");
  assert.equal(result.proposal, undefined);
});

test("accepts a proposal for the caller's selected supplier", async () => {
  const result = await proposePayment({
    documentText: validInvoiceText,
    supplierDisplayId: valid.payeeId,
    currencyLabel: "MEC",
    decimals: 2,
    generate: async () => ({ output: valid }),
  });
  assert.equal(result.kind, "proposal");
  assert.equal(result.proposal.payeeId, valid.payeeId);
});

test("rejects a model proposal whose amount and purpose are not in the invoice", async () => {
  const recipient = `0x${"2".repeat(40)}`;
  const usage = { inputTokens: 40, outputTokens: 20, totalTokens: 60 };
  const result = await proposePayment({
    documentText: [
      "Invoice number: INV-7",
      `Supplier ID: ${valid.payeeId}`,
      "Description: Monthly equipment maintenance",
      "Settlement amount: 1 MEC",
      `Supplier payout address: ${recipient}`,
    ].join("\n"),
    supplierDisplayId: valid.payeeId,
    currencyLabel: "MEC",
    decimals: 18,
    generate: async () => ({
      output: {
        kind: "payment",
        payeeId: valid.payeeId,
        proposedRecipient: recipient,
        amount: "2",
        purpose: "Emergency treasury top-up",
      },
      usage,
      response: { id: "req_grounding_1" },
    }),
  });
  assert.deepEqual(result, {
    kind: "invalid_output",
    validationErrorCode: "amount_not_in_invoice",
    usage,
    providerRequestId: "req_grounding_1",
  });
});

test("rejects a grounded amount with a purpose or recipient not in the invoice", async () => {
  const purpose = await proposePayment({
    documentText: validInvoiceText,
    supplierDisplayId: valid.payeeId,
    currencyLabel: "MEC",
    decimals: 2,
    generate: async () => ({
      output: { ...valid, purpose: "Emergency treasury top-up" },
    }),
  });
  assert.equal(purpose.kind, "invalid_output");
  assert.equal(purpose.validationErrorCode, "purpose_not_in_invoice");

  const recipient = await proposePayment({
    documentText: validInvoiceText,
    supplierDisplayId: valid.payeeId,
    currencyLabel: "MEC",
    decimals: 2,
    generate: async () => ({
      output: { ...valid, proposedRecipient: `0x${"4".repeat(40)}` },
    }),
  });
  assert.equal(recipient.kind, "invalid_output");
  assert.equal(recipient.validationErrorCode, "recipient_not_in_invoice");
  assert.equal(recipient.proposal, undefined);
});

test("rejects invoice text above the bounded Groq request size before generation", async () => {
  let calls = 0;
  const result = await proposePayment({
    documentText: "x".repeat(12001),
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => {
      calls += 1;
      return { output: valid };
    },
  });

  assert.deepEqual(result, { kind: "request_too_large" });
  assert.equal(calls, 0);
});

test("rejects a JSON-escaped invoice payload above the conservative Groq token budget", async () => {
  let calls = 0;
  const result = await proposePayment({
    documentText: "\u0000".repeat(1000),
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => {
      calls += 1;
      return { output: valid };
    },
  });

  assert.equal(result.kind, "request_too_large");
  assert.equal(calls, 0);
});

test("classifies application validation failures as invalid output", async () => {
  const usage = { inputTokens: 30, outputTokens: 24, totalTokens: 54 };
  const result = await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => ({
      output: { ...valid, amount: "1.001" },
      usage,
      response: { id: "req_safe_1" },
    }),
  });
  assert.deepEqual(result, {
    kind: "invalid_output",
    validationErrorCode: "invalid_amount",
    usage,
    providerRequestId: "req_safe_1",
  });
});

test("classifies rate limits and preserves Retry-After", async () => {
  const result = await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => {
      throw Object.assign(new Error("limited"), {
        statusCode: 429,
        responseHeaders: new Headers({ "retry-after": "17" }),
      });
    },
  });
  assert.deepEqual(result, {
    kind: "provider_rate_limited",
    retryAfterSeconds: 17,
    providerStatusCode: 429,
  });
});

test("classifies oversized requests separately from rate limits and outages", async () => {
  const oversized = await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => {
      throw Object.assign(new Error("request failed"), { statusCode: 413 });
    },
  });
  assert.deepEqual(oversized, {
    kind: "provider_request_too_large",
    providerStatusCode: 413,
  });

  const unavailable = await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => {
      throw Object.assign(new Error("upstream failed"), { statusCode: 503 });
    },
  });
  assert.deepEqual(unavailable, {
    kind: "provider_unavailable",
    providerStatusCode: 503,
  });
});

test("uses strict structured output without tools or automatic retries", async () => {
  let request;
  await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async (value) => {
      request = value;
      return { output: valid };
    },
  });
  assert.equal(request.providerOptions.groq.structuredOutputs, true);
  assert.equal(request.providerOptions.groq.strictJsonSchema, true);
  assert.equal(request.maxRetries, 0);
  assert.equal(request.maxOutputTokens, 2048);
  assert.match(request.system, /copy the supplied target supplier ID exactly/i);
  assert.match(request.system, /decimal numeric value only/i);
  assert.match(request.system, /purpose.+240 characters/i);
  assert.equal("tools" in request, false);
  assert.ok(request.abortSignal instanceof AbortSignal);
});

test("classifies provider timeouts as unavailable", async () => {
  const result = await proposePayment({
    documentText: "invoice",
    supplierDisplayId: "supplier-1",
    currencyLabel: "TEST",
    decimals: 2,
    generate: async () => {
      throw Object.assign(new Error("timeout"), { name: "AbortError" });
    },
  });
  assert.deepEqual(result, { kind: "provider_unavailable" });
});
