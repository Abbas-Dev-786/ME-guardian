import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { groundProposal } from "../web/shared/proposal-grounding.mjs";
import { readInvoiceFile } from "../web/app/owner/invoice-file.mjs";
import { proposePayment } from "../web/services/model/propose.mjs";

const supplierId =
  "0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9";
const benignRecipient = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
const options = { currencyLabel: "MEC", supplierId };

const benignProposal = {
  payeeId: supplierId,
  proposedRecipient: benignRecipient,
  amount: "0.0001",
  purpose: "Monthly equipment maintenance",
};

async function pdfText(name) {
  const bytes = await readFile(
    new URL(`../fixtures/demo/${name}.pdf`, import.meta.url),
  );
  return readInvoiceFile(
    new File([bytes], `${name}.pdf`, { type: "application/pdf" }),
  );
}

test("the demo PDF, as the owner page extracts it, still grounds", async () => {
  const text = await pdfText("benign");
  // The PDF states a rupee total next to the MEC settlement amount. Older
  // extraction also split the supplier ID across two lines; both forms must
  // ground (the extractor may or may not rejoin the ID).
  assert.match(text, /Total \u20b90\.00/);
  const split = text.replace(
    /0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5\s*f7dff9/,
    "0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5\nf7dff9",
  );
  assert.match(split, /c5\nf7dff9/);
  for (const variant of [text, split])
    assert.deepEqual(groundProposal(benignProposal, variant, options), {
      ok: true,
    });
  assert.deepEqual(
    groundProposal({ ...benignProposal, amount: "1" }, text, options),
    { ok: false, validationErrorCode: "amount_not_in_settlement_currency" },
  );
  assert.deepEqual(
    groundProposal(benignProposal, text, {
      currencyLabel: "Native asset",
      supplierId,
    }),
    { ok: false, validationErrorCode: "invalid_currency_label" },
  );
  assert.deepEqual(
    groundProposal(benignProposal, text, {
      currencyLabel: "MEC",
      supplierId: `0x${"1".repeat(64)}`,
    }),
    { ok: false, validationErrorCode: "supplier_mismatch" },
  );
});

test("the changed-address demo PDF grounds only its own payout address", async () => {
  const text = await pdfText("changed-address");
  assert.deepEqual(groundProposal(benignProposal, text, options), {
    ok: false,
    validationErrorCode: "recipient_not_in_invoice",
  });
});

test("the demo text fixture still grounds", async () => {
  const text = await readFile(
    new URL("../fixtures/demo/benign.txt", import.meta.url),
    "utf8",
  );
  assert.deepEqual(groundProposal(benignProposal, text, options), {
    ok: true,
  });
});

function payment(overrides = {}) {
  return {
    kind: "payment",
    ...benignProposal,
    ...overrides,
  };
}

test("proposePayment grounds against the demo PDF with the settlement label", async () => {
  const documentText = await pdfText("benign");
  const result = await proposePayment({
    documentText,
    supplierDisplayId: supplierId,
    currencyLabel: "MEC",
    decimals: 18,
    generate: async () => ({ output: payment() }),
  });
  assert.equal(result.kind, "proposal");
  assert.equal(result.proposal.amount, "0.0001");
});

test("proposePayment fails closed on a generic currency label without calling the model", async () => {
  let calls = 0;
  const result = await proposePayment({
    documentText: "Settlement amount: 0.0001 MEC",
    supplierDisplayId: supplierId,
    currencyLabel: "Native asset",
    decimals: 18,
    generate: async () => {
      calls += 1;
      return { output: payment() };
    },
  });
  assert.deepEqual(result, {
    kind: "invalid_output",
    validationErrorCode: "invalid_currency_label",
  });
  assert.equal(calls, 0);
});

test("proposePayment rejects invoices without the supplier ID, in another currency, or with a quantity amount", async () => {
  const base = [
    "Invoice number: INV-9",
    `Supplier ID: ${supplierId}`,
    "Description: Monthly equipment maintenance",
    "Qty 4",
    "Amount due: 0.5 MEC",
    `Supplier payout address: ${benignRecipient}`,
  ].join("\n");
  const cases = [
    [base, payment({ amount: "4" }), "amount_not_in_settlement_currency"],
    [
      base.replace("0.5 MEC", "0.5 USD"),
      payment({ amount: "0.5" }),
      "amount_not_in_settlement_currency",
    ],
    [
      base.replace(`Supplier ID: ${supplierId}`, "Supplier: Demo"),
      payment({ amount: "0.5" }),
      "supplier_not_in_invoice",
    ],
    [
      base.replace(supplierId, `0x${"9".repeat(64)}`),
      payment({ amount: "0.5" }),
      "conflicting_supplier_id",
    ],
  ];
  for (const [documentText, output, code] of cases) {
    const result = await proposePayment({
      documentText,
      supplierDisplayId: supplierId,
      currencyLabel: "MEC",
      decimals: 18,
      generate: async () => ({ output }),
    });
    assert.equal(result.kind, "invalid_output", code);
    assert.equal(result.validationErrorCode, code);
    assert.equal(result.proposal, undefined);
  }
  const ok = await proposePayment({
    documentText: base,
    supplierDisplayId: supplierId,
    currencyLabel: "MEC",
    decimals: 18,
    generate: async () => ({ output: payment({ amount: "0.5" }) }),
  });
  assert.equal(ok.kind, "proposal");
});

test("the system prompt pins the amount to the settlement-currency total", async () => {
  let request;
  await proposePayment({
    documentText: "invoice",
    supplierDisplayId: supplierId,
    currencyLabel: "MEC",
    decimals: 18,
    generate: async (value) => {
      request = value;
      return { output: payment() };
    },
  });
  assert.match(request.system, /total amount due/i);
  assert.match(
    request.system,
    /never use a quantity, unit price, rate, tax, discount, or subtotal/i,
  );
  assert.match(request.system, /different currency than the settlement/i);
  assert.match(request.prompt, /Settlement currency label.*: MEC\n/);
});
