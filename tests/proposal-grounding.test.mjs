import test from "node:test";
import assert from "node:assert/strict";
import {
  groundProposal,
  invoiceAmountTokens,
  settlementAmounts,
  usableCurrencyLabel,
} from "../web/shared/proposal-grounding.mjs";

const payeeId = `0x${"ab".repeat(32)}`;
const otherPayeeId = `0x${"cd".repeat(32)}`;
const recipient = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
const options = { currencyLabel: "MEC", supplierId: payeeId };

function invoice(
  amountLine,
  extra = "",
  supplierLine = `Supplier ID: ${payeeId}`,
) {
  return [
    "Invoice number: GDN-2026-1209",
    "Invoice Date: 2026-12-09 10:30",
    supplierLine,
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

function fails(validationErrorCode) {
  return { ok: false, validationErrorCode };
}

test("rejects the reviewer case: invoice for 1 MEC, model proposes 2 MEC with another purpose", () => {
  const text = invoice("Settlement amount: 1 MEC");
  assert.deepEqual(
    groundProposal(
      proposal({ amount: "2", purpose: "Emergency treasury top-up" }),
      text,
      options,
    ),
    fails("amount_not_in_invoice"),
  );
  assert.deepEqual(
    groundProposal(
      proposal({ purpose: "Emergency treasury top-up" }),
      text,
      options,
    ),
    fails("purpose_not_in_invoice"),
  );
});

test("accepts amounts tagged with the settlement currency as exact decimals", () => {
  const cases = [
    ["Settlement amount: 1 MEC", "1"],
    ["Settlement amount: 1 MEC", "1.00"],
    ["Settlement amount: 1.00 MEC", "1"],
    ["Settlement amount: MEC 1.00", "1.0"],
    ["Amount due: MEC: 2.5", "2.5"],
    ["Amount due: MEC:2.5", "2.5"],
    ["Total: 3 mec.", "3"],
    ["Total (MEC): 1,000.50", "1000.50"],
    ["Total: 1,234,567 MEC", "1234567"],
    ["Settlement amount: 0.0001 MEC", "0.0001"],
    ["Total 0.25\tMEC", "0.25"],
  ];
  for (const [line, amount] of cases)
    assert.deepEqual(
      groundProposal(proposal({ amount }), invoice(line), options),
      { ok: true },
      `${line} should ground ${amount}`,
    );
});

test("rejects amounts that are untagged or tagged with another currency", () => {
  const cases = [
    ["Total: $1", "1"],
    ["Total: \u20ac1.50.", "1.5"],
    ["Amount:1.25", "1.25"],
    ["Amount due: 0.5 USD", "0.5"],
    ["Amount due: USD 0.5", "0.5"],
    ["Amount due: 0.5 MECX", "0.5"],
    ["Amount due: 0.5 XMEC", "0.5"],
    ["Amount due: 0.5\nMEC", "0.5"],
  ];
  for (const [line, amount] of cases)
    assert.deepEqual(
      groundProposal(proposal({ amount }), invoice(line), options),
      fails("amount_not_in_settlement_currency"),
      `${JSON.stringify(line)} should not ground ${amount}`,
    );
});

test("rejects a quantity proposed as the amount (would pay 8x)", () => {
  const text = invoice(
    "Item Qty Rate\nMonthly equipment maintenance 4 0.125\nAmount due: 0.5 MEC",
  );
  assert.deepEqual(
    groundProposal(proposal({ amount: "4" }), text, options),
    fails("amount_not_in_settlement_currency"),
  );
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.125" }), text, options),
    fails("amount_not_in_settlement_currency"),
  );
  assert.deepEqual(groundProposal(proposal({ amount: "0.5" }), text, options), {
    ok: true,
  });
});

test("rejects a USD invoice settled in MEC", () => {
  const text = invoice("Qty 1\nAmount due: 0.5 USD");
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.5" }), text, options),
    fails("amount_not_in_settlement_currency"),
  );
});

test("requires one unambiguous settlement total and catches wrapped or foreign totals", () => {
  for (const [text, amount] of [
    [invoice("Line item: 0.0002 MEC\nTotal due:\n0.0001 MEC"), "0.0002"],
    [invoice("Tax: 0.0001 MEC\nTotal due: 0.0001 USD"), "0.0001"],
    [invoice("Service: 0.0001 MEC"), "0.0001"],
    [invoice("Total due: 0.0001 MEC\nBalance due: 0.0001 MEC"), "0.0001"],
  ])
    assert.deepEqual(
      groundProposal(proposal({ amount }), text, options),
      fails("conflicting_settlement_total"),
      text,
    );

  assert.deepEqual(
    groundProposal(
      proposal({ amount: "0.0001" }),
      invoice("Line item: 0.0002 MEC\nTotal due:\n0.0001 MEC"),
      options,
    ),
    { ok: true },
  );
});

test("rejects a tagged amount that differs from the stated settlement total", () => {
  const unitPrice = invoice("4 x 0.125 MEC\nAmount due: 0.5 MEC");
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.125" }), unitPrice, options),
    fails("conflicting_settlement_total"),
  );
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.5" }), unitPrice, options),
    { ok: true },
  );

  const withTax = invoice("Sub Total: 0.4 MEC\nTax: 0.1 MEC\nTotal: 0.5 MEC");
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.5" }), withTax, options),
    { ok: true },
  );
  for (const amount of ["0.4", "0.1"])
    assert.deepEqual(
      groundProposal(proposal({ amount }), withTax, options),
      fails("conflicting_settlement_total"),
    );

  const twoTotals = invoice("Total: 1 MEC\nBalance due: 0.5 MEC");
  for (const amount of ["1", "0.5"])
    assert.deepEqual(
      groundProposal(proposal({ amount }), twoTotals, options),
      fails("conflicting_settlement_total"),
    );
});

test("allows other currencies elsewhere when the settlement amount is explicit", () => {
  const text = invoice(
    "Settlement amount: 0.0001 MEC",
    "Sub Total 0.00\nTax: 0.00 USD",
  );
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.0001" }), text, options),
    { ok: true },
  );
});

test("requires the target supplier ID in the invoice", () => {
  const text = invoice(
    "Settlement amount: 1 MEC",
    "",
    "Supplier: Demo Supplies",
  );
  assert.deepEqual(
    groundProposal(proposal(), text, options),
    fails("supplier_not_in_invoice"),
  );
  // A truncated ID does not count.
  const truncated = invoice(
    "Settlement amount: 1 MEC",
    "",
    `Supplier ref: ${payeeId.slice(0, 64)}`,
  );
  assert.deepEqual(
    groundProposal(proposal(), truncated, options),
    fails("supplier_not_in_invoice"),
  );
});

test("rejects an invoice whose labelled supplier ID differs from the target", () => {
  const text = invoice(
    "Settlement amount: 1 MEC",
    "",
    `Supplier ID: ${otherPayeeId}`,
  );
  assert.deepEqual(
    groundProposal(proposal(), text, options),
    fails("conflicting_supplier_id"),
  );
  // Even when the target also appears elsewhere, a conflicting labelled ID
  // wins.
  const both = invoice(
    "Settlement amount: 1 MEC",
    `Reference: ${payeeId}`,
    `Payee ID:\n${otherPayeeId}`,
  );
  assert.deepEqual(
    groundProposal(proposal(), both, options),
    fails("conflicting_supplier_id"),
  );
  const malformed = invoice(
    "Settlement amount: 1 MEC",
    `Reference: ${payeeId}`,
    `Supplier ID: ${payeeId.slice(0, 60)}`,
  );
  assert.deepEqual(
    groundProposal(proposal(), malformed, options),
    fails("conflicting_supplier_id"),
  );
});

test("matches a supplier ID split across lines, case-insensitively", () => {
  const id =
    "0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9";
  const split = `Supplier ID:\n${id.slice(0, 60).toUpperCase().replace("0X", "0x")}\n${id.slice(60)}`;
  const text = invoice("Settlement amount: 1 MEC", "", split);
  assert.deepEqual(
    groundProposal(proposal({ payeeId: id }), text, {
      currencyLabel: "MEC",
      supplierId: id.toUpperCase().replace("0X", "0x"),
    }),
    { ok: true },
  );
  const spaced = invoice(
    "Settlement amount: 1 MEC",
    "",
    `Supplier ID: ${id.slice(0, 30)} ${id.slice(30, 50)}\r\n${id.slice(50)}`,
  );
  assert.deepEqual(
    groundProposal(proposal({ payeeId: id }), spaced, {
      currencyLabel: "MEC",
      supplierId: id,
    }),
    { ok: true },
  );
});

test("rejects a proposal for a supplier other than the target", () => {
  const text = invoice("Settlement amount: 1 MEC");
  assert.deepEqual(
    groundProposal(proposal({ payeeId: otherPayeeId }), text, options),
    fails("supplier_mismatch"),
  );
});

test("fails closed on an unusable currency label or target supplier ID", () => {
  const text = invoice("Settlement amount: 1 MEC");
  for (const currencyLabel of [
    "Native asset",
    "configured test asset",
    "",
    " ",
    "M",
    "1MEC",
    "$",
    undefined,
    null,
  ])
    assert.deepEqual(
      groundProposal(proposal(), text, { currencyLabel, supplierId: payeeId }),
      fails("invalid_currency_label"),
      `${JSON.stringify(currencyLabel)} must be rejected`,
    );
  assert.deepEqual(
    groundProposal(proposal(), text),
    fails("invalid_currency_label"),
  );
  for (const supplierId of ["ACME", `0x${"ab".repeat(31)}`, undefined])
    assert.deepEqual(
      groundProposal(proposal(), text, { currencyLabel: "MEC", supplierId }),
      fails("invalid_target_supplier_id"),
    );
});

test("accepts usable currency codes and symbols", () => {
  for (const label of ["MEC", "ETH", "tBNB", "USDC.e", "USD-T", " MEC "])
    assert.equal(usableCurrencyLabel(label), label.trim());
  assert.deepEqual(settlementAmounts("Total: 5 USDC.e", "USDC.e"), [
    { amount: "5", total: true },
  ]);
  assert.deepEqual(settlementAmounts("Total: USD-T 5", "USD-T"), [
    { amount: "5", total: true },
  ]);
});

test("does not compare amounts with floating point", () => {
  const text = invoice("Settlement amount: 0.30000000000000004 MEC");
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.3" }), text, options),
    fails("amount_not_in_invoice"),
  );
  assert.deepEqual(
    groundProposal(proposal({ amount: "0.30000000000000004" }), text, options),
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
      options,
    ),
    { ok: true },
  );
  assert.deepEqual(
    groundProposal(
      proposal({ purpose: "Monthly equipment repair" }),
      text,
      options,
    ),
    fails("purpose_not_in_invoice"),
  );
});

test("requires the recipient to appear as a whole address, case-insensitively", () => {
  const text = invoice("Settlement amount: 1 MEC");
  assert.deepEqual(
    groundProposal(
      proposal({ proposedRecipient: recipient.toLowerCase() }),
      text,
      options,
    ),
    { ok: true },
  );
  assert.deepEqual(
    groundProposal(
      proposal({ proposedRecipient: `0x${"3".repeat(40)}` }),
      text,
      options,
    ),
    fails("recipient_not_in_invoice"),
  );
  // The first 40 hex characters of the 64-hex supplier ID are not an address.
  assert.deepEqual(
    groundProposal(
      proposal({ proposedRecipient: `0x${"ab".repeat(20)}` }),
      text,
      options,
    ),
    fails("recipient_not_in_invoice"),
  );
});

test("rejects missing document text", () => {
  assert.equal(groundProposal(proposal(), undefined, options).ok, false);
});
