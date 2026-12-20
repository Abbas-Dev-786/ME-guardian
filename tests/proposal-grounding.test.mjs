import test from "node:test";
import assert from "node:assert/strict";
import {
  groundProposal,
  invoiceAmountTokens,
} from "../web/shared/proposal-grounding.mjs";

const payeeId = `0x${"ab".repeat(32)}`;
const recipient = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";

function invoice(amountLine, extra = "") {
  return [
    "Invoice number: GDN-2026-1209",
    "Invoice Date: 2026-12-09 10:30",
    `Supplier ID: ${payeeId}`,
    "Description: Monthly   equipment\nmaintenance",
    amountLine,
    `Supplier payout address: ${recipient}`,
    extra,
  ].join("\n");
}

function proposal(overrides = {}) {
  return {
    payeeId,
    proposedRecipient: recipient,
    amount: "1",
    purpose: "Monthly equipment maintenance",
    ...overrides,
  };
}

test("rejects the reviewer case: invoice for 1 MEC, model proposes 2 MEC with another purpose", () => {
  const text = invoice("Settlement amount: 1 MEC");
  assert.deepEqual(
    groundProposal(
      proposal({ amount: "2", purpose: "Emergency treasury top-up" }),
      text,
    ),
    { ok: false, validationErrorCode: "amount_not_in_invoice" },
  );
  assert.deepEqual(
    groundProposal(proposal({ purpose: "Emergency treasury top-up" }), text),
    { ok: false, validationErrorCode: "purpose_not_in_invoice" },
  );
});

test("accepts amounts in common invoice formats as exact decimals", () => {
  const cases = [
    ["Settlement amount: 1 MEC", "1"],
    ["Settlement amount: 1 MEC", "1.00"],
    ["Settlement amount: 1.00 MEC", "1"],
    ["Settlement amount: MEC 1.00", "1.0"],
    ["Total: $1", "1"],
    ["Total: €1.50.", "1.5"],
    ["Total (MEC): 1,000.50", "1000.50"],
    ["Total: 1,234,567 MEC", "1234567"],
    ["Settlement amount: 0.0001 MEC", "0.0001"],
    ["Amount:1.25", "1.25"],
  ];
  for (const [line, amount] of cases)
    assert.deepEqual(
      groundProposal(proposal({ amount }), invoice(line)),
      { ok: true },
      `${line} should ground ${amount}`,
    );
});

test("does not compare amounts with floating point", () => {
  const text = invoice("Settlement amount: 0.30000000000000004 MEC");
  assert.deepEqual(groundProposal(proposal({ amount: "0.3" }), text), {
    ok: false,
    validationErrorCode: "amount_not_in_invoice",
  });
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.30000000000000004" }), text),
    { ok: true },
  );
});

test("ignores digits that are part of addresses, IDs, dates, and glued tokens", () => {
  const text = [
    `Supplier ID: 0x${"1".repeat(64)}`,
    `Payout: 0x${"2".repeat(40)}`,
    "Invoice INV1001 ref INV-77 #88 PO 12/31 dated 2026-01-15 at 10:30",
    "Items 1001A, 5MEC, USD9, 007, 1,0000, 15% tax, 0x12ab",
  ].join("\n");
  assert.deepEqual(invoiceAmountTokens(text), []);
});

test("tokenizes standalone numbers and normalizes them", () => {
  assert.deepEqual(
    invoiceAmountTokens("Qty 3, rate $1,000.50, total 3,001.50 MEC, fee 0.10."),
    ["3", "1000.5", "3001.5", "0.1"],
  );
});

test("matches purpose after collapsing whitespace, case-insensitively", () => {
  const text = invoice("Settlement amount: 1 MEC");
  assert.deepEqual(
    groundProposal(
      proposal({ purpose: "monthly EQUIPMENT  maintenance" }),
      text,
    ),
    { ok: true },
  );
  assert.deepEqual(
    groundProposal(proposal({ purpose: "Monthly equipment repair" }), text),
    { ok: false, validationErrorCode: "purpose_not_in_invoice" },
  );
});

test("requires the recipient to appear as a whole address, case-insensitively", () => {
  const text = invoice("Settlement amount: 1 MEC");
  assert.deepEqual(
    groundProposal(
      proposal({ proposedRecipient: recipient.toLowerCase() }),
      text,
    ),
    { ok: true },
  );
  assert.deepEqual(
    groundProposal(
      proposal({ proposedRecipient: `0x${"3".repeat(40)}` }),
      text,
    ),
    { ok: false, validationErrorCode: "recipient_not_in_invoice" },
  );
  // The first 40 hex characters of the 64-hex supplier ID are not an address.
  assert.deepEqual(
    groundProposal(
      proposal({ proposedRecipient: `0x${"ab".repeat(20)}` }),
      text,
    ),
    { ok: false, validationErrorCode: "recipient_not_in_invoice" },
  );
});

test("rejects missing document text", () => {
  assert.equal(groundProposal(proposal(), undefined).ok, false);
});
