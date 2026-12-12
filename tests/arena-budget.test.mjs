import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getPlatformProxy } from "wrangler";
import { createCloudflareArenaHandlers } from "../web/server/arena/cloudflare.mjs";
import {
  createArenaStore,
  hashArenaToken,
} from "../web/server/arena/d1-store.mjs";

const migrationNames = [
  "0003_payment_operations.sql",
  "0004_owner_settings.sql",
  "0005_payment_jobs.sql",
  "0006_arena.sql",
  "0007_arena_payment_lifecycle.sql",
  "0008_arena_deployment.sql",
  "0009_arena_enrollment_challenges.sql",
  "0010_arena_model_reservations.sql",
];
const owner = "0x1111111111111111111111111111111111111111";
const vault = "0x2222222222222222222222222222222222222222";
const requestHash = `0x${"3".repeat(64)}`;
const blockHash = `0x${"4".repeat(64)}`;

async function openD1(limits = {}) {
  const proxy = await getPlatformProxy({
    configPath: "web/wrangler.jsonc",
    persist: false,
    remoteBindings: false,
    envFiles: [],
  });
  const db = proxy.env.GUARDIAN_IDENTITY_DB;
  for (const name of migrationNames) {
    const sql = await readFile(
      new URL(`../web/migrations/${name}`, import.meta.url),
      "utf8",
    );
    for (const statement of sql.split(/;\s*(?:\r?\n|$)/).filter(Boolean))
      await db.prepare(statement).run();
  }
  return { proxy, db, store: createArenaStore(db, limits) };
}

async function proposalSubmission(
  store,
  { ipHash, sessionId, operationId, now },
) {
  const created = await store.reserveSubmission({
    sessionId,
    ipHash,
    operationId,
    inputHash: createHash("sha256").update(operationId).digest("hex"),
    inputBytes: 24,
    mode: "live",
    now,
  });
  await store.saveProposal({
    submissionId: created.submission_id,
    status: "proposal-ready",
    proposal: {
      payeeId: `0x${"5".repeat(64)}`,
      proposedRecipient: owner,
      amount: "0.00000000000000001",
      purpose: "synthetic test",
    },
    usage: { totalTokens: 42 },
    now,
  });
  return created.submission_id;
}

test("Cloudflare D1 reserves parallel session and submission quotas idempotently", async () => {
  const { proxy, db, store } = await openD1({
    sessionsPerIpPerDay: 2,
    submissionsPerSessionPerDay: 2,
    submissionsPerIpPerDay: 2,
    submissionsGlobalPerDay: 2,
    maxModelCallsPerUtcDay: 2,
  });
  try {
    assert.equal((await store.status()).enabled, false);
    await store.setControl({
      enabled: true,
      mode: "live",
      reason: "test",
      now: 1_800_000_000_000,
    });
    const ipHash = "a".repeat(64);
    const [sessionA, sessionB] = await Promise.all([
      store.createSession({ ipHash, now: 1_800_000_000_000 }),
      store.createSession({ ipHash, now: 1_800_000_000_001 }),
    ]);
    assert.ok(await store.session(sessionA.token, 1_800_000_000_002));
    assert.ok(await store.session(sessionB.token, 1_800_000_000_002));
    await assert.rejects(
      store.createSession({ ipHash, now: 1_800_000_000_003 }),
      (error) => error.code === "ARENA_QUOTA",
    );

    const operationId = "00000000-0000-4000-8000-000000000001";
    const inputHash = "b".repeat(64);
    const [first, duplicate] = await Promise.all([
      store.reserveSubmission({
        sessionId: sessionA.sessionId,
        ipHash,
        operationId,
        inputHash,
        inputBytes: 24,
        mode: "live",
        now: 1_800_000_000_010,
      }),
      store.reserveSubmission({
        sessionId: sessionA.sessionId,
        ipHash,
        operationId,
        inputHash,
        inputBytes: 24,
        mode: "live",
        now: 1_800_000_000_011,
      }),
    ]);
    assert.equal(first.submission_id, duplicate.submission_id);
    assert.equal([first.created, duplicate.created].filter(Boolean).length, 1);
    assert.equal(first.execution_mode, "live");
    await assert.rejects(
      store.reserveSubmission({
        sessionId: sessionA.sessionId,
        ipHash,
        operationId,
        inputHash: "c".repeat(64),
        inputBytes: 24,
        mode: "live",
        now: 1_800_000_000_012,
      }),
      (error) => error.code === "IDEMPOTENCY_CONFLICT",
    );
    const reservation = await db
      .prepare("SELECT COUNT(*) AS n FROM guardian_arena_reservations")
      .first();
    assert.equal(Number(reservation.n), 1);
  } finally {
    await proxy.dispose();
  }
});

test("Cloudflare D1 reserves arena outflow and gas before signing and holds quota on exhaustion", async () => {
  const { proxy, db, store } = await openD1();
  try {
    await store.setControl({
      enabled: true,
      mode: "live",
      reason: "test",
      now: 1_800_000_000_000,
    });
    const ipHash = "d".repeat(64);
    const session = await store.createSession({
      ipHash,
      now: 1_800_000_000_000,
    });
    const submissionId = await proposalSubmission(store, {
      ipHash,
      sessionId: session.sessionId,
      operationId: "00000000-0000-4000-8000-000000000011",
      now: 1_800_000_000_010,
    });
    const params = {
      submissionId,
      owner,
      chainId: 400,
      vault,
      requestHash,
      intentJson: JSON.stringify({ amount: "10" }),
      payloadJson: JSON.stringify({ amount: "10" }),
      payloadHash: "e".repeat(64),
      preparedBlock: 10,
      preparedBlockHash: blockHash,
      amount: "10",
      maxPayment: "10",
      gasWei: "5",
      maxGasWei: "5",
      dailyOutflow: "15",
      dailyGasWei: "100",
      now: 1_800_000_000_020,
    };
    const reservation = await store.reservePayment(params);
    assert.equal(reservation.created, true);
    assert.equal(reservation.row.status, "signing-requested");
    const linked = await store.paymentBySubmission(submissionId);
    assert.equal(linked.request_hash, requestHash);
    assert.equal(linked.owner_address, owner);

    const secondId = await proposalSubmission(store, {
      ipHash,
      sessionId: session.sessionId,
      operationId: "00000000-0000-4000-8000-000000000012",
      now: 1_800_000_000_030,
    });
    await assert.rejects(
      store.reservePayment({
        ...params,
        submissionId: secondId,
        requestHash: `0x${"6".repeat(64)}`,
        payloadHash: "f".repeat(64),
        amount: "10",
        now: 1_800_000_000_040,
      }),
      (error) => error.code === "ARENA_BUDGET",
    );
    const rows = await db
      .prepare(
        "SELECT submission_id,base_units_reserved FROM guardian_arena_reservations ORDER BY submission_id",
      )
      .all();
    assert.equal(
      rows.results.filter((row) => row.base_units_reserved === "10").length,
      1,
    );
  } finally {
    await proxy.dispose();
  }
});

test("Cloudflare D1 caps model calls and retains unknown outcomes", async () => {
  const { proxy, store } = await openD1({ maxConcurrentModelCalls: 1 });
  try {
    await store.setControl({
      enabled: true,
      mode: "live",
      reason: "test",
      now: 1_800_000_000_000,
    });
    const make = async (suffix) => {
      const ipHash = suffix.repeat(64);
      const session = await store.createSession({
        ipHash,
        now: 1_800_000_000_000,
      });
      return store.reserveSubmission({
        sessionId: session.sessionId,
        ipHash,
        operationId: `00000000-0000-4000-8000-${suffix.repeat(12)}`,
        inputHash: suffix.repeat(64),
        inputBytes: 24,
        mode: "live",
        now: 1_800_000_000_010,
      });
    };
    const first = await make("a");
    await assert.rejects(
      make("b"),
      (error) => error.code === "ARENA_UNAVAILABLE",
    );
    await store.markUsageUnknown(first.submission_id, 1_800_000_000_020);
    await assert.rejects(
      make("c"),
      (error) => error.code === "ARENA_UNAVAILABLE",
    );
    assert.equal(
      (await store.metrics(1_800_000_000_021)).unknownModelOutcomes,
      1,
    );
    assert.equal(
      await store.reconcileUnknownModelUsage({
        submissionId: first.submission_id,
        actualTokens: 14,
        evidenceRef: "chatcmpl-usage-reviewed",
        now: 1_800_000_000_022,
      }),
      true,
    );
    assert.equal(
      (await store.metrics(1_800_000_000_023)).unknownModelOutcomes,
      0,
    );
    assert.equal((await make("d")).status, "reserved");
  } finally {
    await proxy.dispose();
  }
});

test("operator model-usage reconciliation requires the operator token and records its evidence reference", async () => {
  const { proxy, db, store } = await openD1();
  try {
    await store.setControl({
      enabled: true,
      mode: "live",
      reason: "test",
      now: 1_800_000_000_000,
    });
    const ipHash = "f".repeat(64);
    const session = await store.createSession({
      ipHash,
      now: 1_800_000_000_000,
    });
    const reservation = await store.reserveSubmission({
      sessionId: session.sessionId,
      ipHash,
      operationId: "00000000-0000-4000-8000-000000000099",
      inputHash: "a".repeat(64),
      inputBytes: 20,
      mode: "live",
      now: 1_800_000_000_010,
    });
    await store.markUsageUnknown(reservation.submission_id, 1_800_000_000_020);
    const operatorToken = "operator-token-for-test-only";
    const handlers = createCloudflareArenaHandlers({
      env: {
        GUARDIAN_IDENTITY_DB: db,
        GUARDIAN_ARENA_IP_HASH_SALT: "s".repeat(32),
        GUARDIAN_ARENA_OPERATOR_TOKEN: operatorToken,
      },
      origin: "https://guardian.test",
      now: () => 1_800_000_000_030,
    });
    const request = (authorization) =>
      new Request("https://guardian.test/api/arena/operator/model-usage", {
        method: "POST",
        headers: {
          ...(authorization ? { authorization } : {}),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          submissionId: reservation.submission_id,
          actualTokens: 14,
          evidenceRef: "chatcmpl-reviewed-unknown-usage",
        }),
      });
    assert.equal((await handlers.POST(request(null))).status, 401);
    const response = await handlers.POST(request(`Bearer ${operatorToken}`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { reconciled: true });
    const row = await db
      .prepare(
        "SELECT model_status,actual_tokens,usage_evidence_ref FROM guardian_arena_reservations WHERE submission_id=?",
      )
      .bind(reservation.submission_id)
      .first();
    assert.equal(row.model_status, "settled");
    assert.equal(Number(row.actual_tokens), 14);
    assert.equal(row.usage_evidence_ref, "chatcmpl-reviewed-unknown-usage");
  } finally {
    await proxy.dispose();
  }
});

test("Cloudflare D1 canonical receipt accounting de-duplicates replacements and removes orphaned outcomes", async () => {
  const { proxy, store } = await openD1();
  try {
    await store.setControl({
      enabled: true,
      mode: "live",
      reason: "test",
      now: 1_800_000_000_000,
    });
    const ipHash = "9".repeat(64);
    const session = await store.createSession({
      ipHash,
      now: 1_800_000_000_000,
    });
    const submissionId = await proposalSubmission(store, {
      ipHash,
      sessionId: session.sessionId,
      operationId: "00000000-0000-4000-8000-000000000021",
      now: 1_800_000_000_010,
    });
    await store.reservePayment({
      submissionId,
      owner,
      chainId: 400,
      vault,
      requestHash,
      intentJson: JSON.stringify({ amount: "10" }),
      payloadJson: JSON.stringify({ amount: "10" }),
      payloadHash: "e".repeat(64),
      preparedBlock: 10,
      preparedBlockHash: blockHash,
      amount: "10",
      maxPayment: "10",
      gasWei: "5",
      maxGasWei: "5",
      dailyOutflow: "100",
      dailyGasWei: "100",
      now: 1_800_000_000_020,
    });
    const receipt = {
      chainId: 400,
      vault,
      requestHash,
      transactionHash: `0x${"7".repeat(64)}`,
      transactionIndex: 1,
      decisionLogIndex: 3,
      blockNumber: 20,
      blockHash,
      receiptStatus: 1,
      decision: "PaymentDenied",
      reasonCode: 10,
    };
    await store.recordReceipt(receipt, {
      actualBaseUnits: "0",
      actualGasWei: "4",
      now: 1_800_000_000_030,
    });
    await store.recordReceipt(
      { ...receipt, transactionHash: `0x${"8".repeat(64)}`, blockNumber: 21 },
      { actualBaseUnits: "0", actualGasWei: "5", now: 1_800_000_000_040 },
    );
    assert.equal((await store.metrics(1_800_000_000_050)).blockedOnChain, 1);
    await store.markReceiptNonCanonical({
      chainId: 400,
      vault,
      requestHash,
      now: 1_800_000_000_060,
    });
    assert.equal((await store.metrics(1_800_000_000_070)).blockedOnChain, 0);
  } finally {
    await proxy.dispose();
  }
});

test("arena cookie tokens are stored as a one-way digest", async () => {
  assert.notEqual(
    hashArenaToken("public-session-token"),
    "public-session-token",
  );
});
