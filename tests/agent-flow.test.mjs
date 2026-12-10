import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openJobStore } from "../web/server/payments/job-store.mjs";

test("payment jobs return the original record for an identical operation retry", () => {
  const db = new DatabaseSync(":memory:");
  const store = openJobStore(db);
  const input = {
    owner: "0x1111111111111111111111111111111111111111",
    chainId: 400,
    vault: "0x2222222222222222222222222222222222222222",
    operationId: "op-1",
    input: { documentText: "invoice" },
  };
  const first = store.create(input);
  const retry = store.create(input);
  assert.equal(retry.jobId, first.jobId);
  assert.equal(retry.status, "queued");
  db.close();
});

test("payment jobs reject reused operation IDs with changed inputs", () => {
  const db = new DatabaseSync(":memory:");
  const store = openJobStore(db);
  const common = {
    owner: "0x1111111111111111111111111111111111111111",
    chainId: 400,
    vault: "0x2222222222222222222222222222222222222222",
    operationId: "op-1",
  };
  store.create({ ...common, input: { documentText: "invoice A" } });
  assert.throws(
    () => store.create({ ...common, input: { documentText: "invoice B" } }),
    { code: "IDEMPOTENCY_CONFLICT" },
  );
  db.close();
});

test("payment jobs allow one retry to reclaim work after a worker restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "guardian-job-restart-"));
  const databasePath = join(directory, "jobs.sqlite");
  let db = new DatabaseSync(databasePath);
  const store = openJobStore(db);
  const owner = "0x1111111111111111111111111111111111111111";
  const job = store.create({
    owner,
    chainId: 400,
    vault: "0x2222222222222222222222222222222222222222",
    operationId: "restart-op",
    input: { documentText: "invoice" },
  });
  const claimedAt = Date.now();

  assert.equal(store.claim(job.jobId, owner, { now: claimedAt }), true);
  db.close();

  db = new DatabaseSync(databasePath);
  const restartedStore = openJobStore(db);
  assert.equal(
    restartedStore.claim(job.jobId, owner, { now: claimedAt + 1 }),
    false,
  );
  assert.equal(
    restartedStore.claim(job.jobId, owner, { now: claimedAt + 120_001 }),
    true,
  );
  assert.equal(
    restartedStore.claim(job.jobId, owner, { now: claimedAt + 120_002 }),
    false,
  );
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test("payment job status follows only its owner-scoped canonical operation", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE payment_operations (
    operation_id TEXT, owner_address TEXT, status TEXT,
    PRIMARY KEY(operation_id, owner_address)
  )`);
  const store = openJobStore(db);
  const owner = "0x1111111111111111111111111111111111111111";
  const job = store.create({
    owner,
    chainId: 400,
    vault: "0x2222222222222222222222222222222222222222",
    operationId: "job-1",
    input: { documentText: "invoice" },
  });
  assert.equal(
    store.attachPaymentOperation(job.jobId, owner, "payment-1"),
    false,
  );
  db.prepare("INSERT INTO payment_operations VALUES (?,?,?)").run(
    "payment-1",
    owner.toLowerCase(),
    "processing",
  );
  assert.equal(
    store.attachPaymentOperation(job.jobId, owner, "payment-1"),
    true,
  );
  assert.equal(store.get({ jobId: job.jobId, owner }).status, "processing");
  db.prepare("UPDATE payment_operations SET status=? WHERE operation_id=?").run(
    "confirmed-executed",
    "payment-1",
  );
  assert.equal(
    store.get({ jobId: job.jobId, owner }).status,
    "confirmed-executed",
  );
  assert.equal(
    store.get({
      jobId: job.jobId,
      owner: "0x3333333333333333333333333333333333333333",
    }),
    null,
  );
  db.close();
});
