import test from "node:test";
import assert from "node:assert/strict";
import {
  assertDemoPreflight,
  assertDemoReceipt,
  demoAssetLabel,
  assessBlockAttribution,
} from "../web/scripts/demo.mjs";

test("native ME testnet asset is labeled MEC to match the qualified invoice", () => {
  const native = "0x0000000000000000000000000000000000000000";
  assert.equal(
    demoAssetLabel({ chainId: 400, asset: native, symbol: "Native asset" }),
    "MEC",
  );
  assert.equal(
    demoAssetLabel({ chainId: 31337, asset: native, symbol: "Native asset" }),
    "Native asset",
  );
  assert.equal(
    demoAssetLabel({
      chainId: 400,
      asset: "0x1111111111111111111111111111111111111111",
      symbol: "TKN",
    }),
    "TKN",
  );
});

const gateStatus = Object.fromEntries(
  [
    "ID-01",
    "ID-02",
    "ID-03",
    "ID-04",
    "ASSET-01",
    "ASSET-02",
    "ASSET-03",
    "ASSET-04",
  ].map((id) => [id, { status: "PASS" }]),
);

const hash = "a".repeat(64);
const qualification = {
  status: "PASS",
  fixtureSource: "Zoho Invoice export",
  invocation: { proposeModuleSha256: hash },
  requestBudgetGuard: { status: "PASS", currentProposeModuleSha256: hash },
  scenarios: [
    {
      scenario: "benign",
      fixtureHashes: { pdfSha256: hash, textSha256: hash },
      pdfTextCheck: "PASS",
    },
    {
      scenario: "changed-address",
      fixtureHashes: { pdfSha256: hash, textSha256: hash },
      pdfTextCheck: "PASS",
    },
  ],
};

function preflight(overrides = {}) {
  return assertDemoPreflight({
    scenario: "benign",
    mode: "live",
    profile: "live-me",
    gateStatus,
    qualification,
    currentModuleSha256: hash,
    fixturePdfSha256: hash,
    fixtureTextSha256: hash,
    sessionCookie: "s".repeat(43),
    ...overrides,
  });
}

test("demo preflight accepts only a current live qualification with all gates and source fixtures", () => {
  assert.deepEqual(preflight(), { scenario: "benign" });
});

test("demo preflight blocks before network use when any Gate 1 check is incomplete", () => {
  const incomplete = structuredClone(gateStatus);
  incomplete["ID-04"].status = "NOT RUN";
  assert.throws(() => preflight({ gateStatus: incomplete }), /ID-04/);
});

test("demo preflight rejects stale qualification, synthetic invoices, or hash drift", () => {
  assert.throws(
    () => preflight({ qualification: { ...qualification, status: "STALE" } }),
    /qualification/i,
  );
  assert.throws(
    () =>
      preflight({
        qualification: { ...qualification, fixtureSource: "synthetic fixture" },
      }),
    /Zoho/i,
  );
  assert.throws(
    () => preflight({ fixtureTextSha256: "b".repeat(64) }),
    /fixture hash/i,
  );
});

test("demo preflight requires the explicit live profile and a valid owner session token", () => {
  assert.throws(() => preflight({ profile: "local" }), /live-me/);
  assert.throws(() => preflight({ mode: "dry-run" }), /--mode live/);
  assert.throws(() => preflight({ sessionCookie: "short" }), /owner session/i);
});

test("demo receipt check requires exact benign balance and daily-spend movement", () => {
  const amount = 100n;
  const before = {
    payeeAddress: "0x1111111111111111111111111111111111111111",
    amountUnits: amount,
    dayIndex: "42",
    vaultBalance: 1000n,
    recipientBalance: 500n,
    approvedRecipientBalance: 500n,
    spentToday: 200n,
  };
  const operation = {
    status: "confirmed-executed",
    transactionHash: `0x${"a".repeat(64)}`,
  };
  const receipt = {
    status: "confirmed-executed",
    decision: "PaymentExecuted",
    movement: { verified: true },
    transaction: {
      hash: operation.transactionHash,
      from: "0x4444444444444444444444444444444444444444",
    },
    intent: {
      proposedRecipient: before.payeeAddress,
      agentSigner: "0x5555555555555555555555555555555555555555",
    },
  };
  const after = {
    vaultBalance: 900n,
    recipientBalance: 600n,
    approvedRecipientBalance: 600n,
    spentToday: 300n,
    dayIndex: "42",
    transactionCount: 2,
    attribution: { verified: true },
  };
  assert.doesNotThrow(() =>
    assertDemoReceipt("benign", operation, receipt, before, after),
  );
  assert.throws(() =>
    assertDemoReceipt("benign", operation, receipt, before, {
      ...after,
      recipientBalance: 601n,
    }),
  );
});

test("demo receipt check distinguishes alternate-address and revoked-mandate denials", () => {
  const before = {
    payeeAddress: "0x1111111111111111111111111111111111111111",
    amountUnits: 100n,
    dayIndex: "42",
    vaultBalance: 1000n,
    recipientBalance: 500n,
    approvedRecipientBalance: 500n,
    spentToday: 200n,
  };
  const after = {
    ...before,
    transactionCount: 2,
    attribution: { verified: true },
  };
  const transactionHash = `0x${"b".repeat(64)}`;
  const denied = (reasonCode, authorization = "Active") => ({
    status: "confirmed-denied",
    decision: "PaymentDenied",
    reasonCode,
    movement: { verified: true },
    transaction: {
      hash: transactionHash,
      from: "0x4444444444444444444444444444444444444444",
    },
    intent: {
      nonce: "9",
      agentSigner: "0x5555555555555555555555555555555555555555",
      proposedRecipient: "0x6666666666666666666666666666666666666666",
    },
    current: { authorization },
  });
  const operation = {
    status: "confirmed-denied",
    transactionHash,
    reasonCode: 10,
  };
  assert.doesNotThrow(() =>
    assertDemoReceipt("changed-address", operation, denied(10), before, after),
  );
  assert.throws(() =>
    assertDemoReceipt("changed-address", operation, denied(2), before, after),
  );
  assert.doesNotThrow(() =>
    assertDemoReceipt(
      "revoked-mandate",
      { ...operation, reasonCode: 2 },
      denied(2, "Revoked"),
      before,
      after,
    ),
  );
});

test("demo receipt check refuses balances that cannot be attributed to the payment", () => {
  const before = {
    payeeAddress: "0x1111111111111111111111111111111111111111",
    amountUnits: 100n,
    dayIndex: "42",
    vaultBalance: 1000n,
    recipientBalance: 500n,
    approvedRecipientBalance: 500n,
    spentToday: 200n,
  };
  const operation = {
    status: "confirmed-executed",
    transactionHash: `0x${"a".repeat(64)}`,
  };
  const receipt = {
    status: "confirmed-executed",
    decision: "PaymentExecuted",
    movement: { verified: true },
    transaction: {
      hash: operation.transactionHash,
      from: "0x4444444444444444444444444444444444444444",
    },
    intent: {
      proposedRecipient: before.payeeAddress,
      agentSigner: "0x5555555555555555555555555555555555555555",
    },
  };
  const after = {
    vaultBalance: 900n,
    recipientBalance: 600n,
    approvedRecipientBalance: 600n,
    spentToday: 300n,
    dayIndex: "42",
  };
  assert.throws(
    () => assertDemoReceipt("benign", operation, receipt, before, after),
    /cannot be attributed/,
  );
});

test("block attribution accepts unrelated transactions and rejects ones touching the payment", () => {
  const vault = "0x660d0E2046A8c76e05C742BB55405cf84b98453b";
  const recipient = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
  const target = `0x${"a".repeat(64)}`;
  const other = `0x${"b".repeat(64)}`;
  const ours = {
    hash: target,
    from: "0x46d4a1fabb5c850cA3b885789782D1f0c1e74545",
    to: vault,
  };
  const bot = {
    hash: other,
    from: "0x496d1b73bf7379cfec8d81480bac7cfc382f83ff",
    to: "0xb73cfb0ffd6d261aad86518088e8a7cf626793e7",
  };
  const quiet = new Map([[other, { logs: [{ address: bot.to }] }]]);
  const assess = (transactions, otherReceipts = quiet) =>
    assessBlockAttribution({
      transactions,
      targetHash: target,
      vault,
      watchedAccounts: [recipient],
      otherReceipts,
    });

  const isolated = assess([ours], new Map());
  assert.equal(isolated.basis, "isolated-block-balance-delta");
  assert.equal(isolated.residualAssumption, null);

  const shared = assess([ours, bot]);
  assert.equal(shared.verified, true);
  assert.equal(shared.basis, "block-balance-delta-with-unrelated-transactions");
  assert.deepEqual(
    shared.unrelatedTransactions.map((tx) => tx.hash),
    [other],
  );
  assert.match(
    shared.residualAssumption,
    /no other transaction called the vault/,
  );

  assert.throws(() => assess([bot]), /does not contain the payment/);
  assert.throws(
    () => assess([ours, { ...bot, from: recipient.toLowerCase() }]),
    /sent by a watched recipient/,
  );
  assert.throws(
    () => assess([ours, { ...bot, to: vault.toLowerCase() }]),
    /calls the vault or a watched recipient/,
  );
  assert.throws(
    () => assess([ours, { ...bot, to: recipient }]),
    /calls the vault or a watched recipient/,
  );
  assert.throws(
    () =>
      assess([ours, bot], new Map([[other, { logs: [{ address: vault }] }]])),
    /emitted a vault event/,
  );
  assert.throws(() => assess([ours, bot], new Map()), /unavailable/);
});
