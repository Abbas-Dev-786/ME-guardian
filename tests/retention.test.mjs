import assert from "node:assert/strict";
import test from "node:test";
import {
  runIdentityRetention,
  runJobsRetention,
} from "../web/server/retention.mjs";
import { openTestD1 } from "./helpers/d1.mjs";

const DAY = 86_400_000;
const now = Date.UTC(2027, 2, 1);
const vault = "0x3333333333333333333333333333333333333333";

test("identity retention follows the approved rules and keeps what is still needed", async (t) => {
  const { db } = await openTestD1(t);
  const run = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .run();
  // Challenges: one day after expiry.
  await run(
    "INSERT INTO owner_challenges (id,address,message,expires_at) VALUES ('old','a','m',?),('new','a','m',?)",
    now - 2 * DAY,
    now - DAY / 2,
  );
  // Sessions: seven days after expiry.
  await run(
    "INSERT INTO owner_sessions (token_hash,address,expires_at,challenge_id,verified_at) VALUES ('old','a',?,'c',0),('new','a',?,'c',0)",
    now - 8 * DAY,
    now - 6 * DAY,
  );
  // Request windows: one hour.
  await run(
    "INSERT INTO identity_requests (requested_at) VALUES (?),(?)",
    now - 2 * 3_600_000,
    now - 60_000,
  );
  await run(
    "INSERT INTO identity_lookup_budget (wallet_address,window_start,requests) VALUES ('a',?,1),('b',?,1)",
    now - 2 * 3_600_000,
    now - 60_000,
  );
  // Private evidence: cleared 61 days after the check; the digest stays.
  await run(
    "INSERT INTO identity_observations (address,checked_at,evidence_digest,private_evidence) VALUES ('a',?,'d1','{\"secret\":1}'),('a',?,'d2','{\"secret\":2}')",
    new Date(now - 62 * DAY).toISOString(),
    new Date(now - 10 * DAY).toISOString(),
  );
  // Supplier proofs: old and superseded, old but still active, recent.
  for (const [id, verifiedAt, version] of [
    ["superseded", now - 100 * DAY, "0"],
    ["active", now - 100 * DAY, "4"],
    ["recent", now - 10 * DAY, "0"],
  ]) {
    await run(
      "INSERT INTO vendor_proof_challenges (challenge_id,owner_address,vault_address,supplier_id,payee_id,vendor_key,payout_address,nonce,deadline,status,created_at,chain_id,payee_version) VALUES (?,'a',?,'s',?,'k','p','1',1,'verified',0,400,?)",
      id,
      vault,
      `0x${id.padEnd(64, "0").replace(/[^0-9a-f]/g, "0")}`,
      version,
    );
    await run(
      "INSERT INTO vendor_registration_proofs (proof_digest,challenge_id,owner_address,supplier_id,payee_id,vendor_key,payout_address,vendor_signature,payout_signature,verified_at) VALUES (?,?,'a','s','x','k','p','0xsig','0xpay',?)",
      `digest-${id}`,
      id,
      verifiedAt,
    );
  }
  // The chain: the "active" proof's payee is still at the version it approved (5).
  const client = {
    async readContract({ args }) {
      const id = args[0];
      return id.startsWith("0xa")
        ? ["0x0", 5n, true, "0x0"]
        : ["0x0", 3n, true, "0x0"];
    },
  };
  const result = await runIdentityRetention({ db, client, now });
  assert.deepEqual(result, {
    challenges: 1,
    sessions: 1,
    requestWindows: 1,
    budgetWindows: 1,
    privateEvidence: 1,
    proofSignatures: 1,
    agentCredentials: 0,
    agentProposals: 0,
    mcpPairingAttempts: 0,
    mePassAttempts: 0,
  });
  const evidence = (
    await db
      .prepare(
        "SELECT evidence_digest, private_evidence FROM identity_observations ORDER BY evidence_digest",
      )
      .all()
  ).results;
  assert.deepEqual(evidence, [
    { evidence_digest: "d1", private_evidence: '{"deleted":true}' },
    { evidence_digest: "d2", private_evidence: '{"secret":2}' },
  ]);
  const proofs = (
    await db
      .prepare(
        "SELECT proof_digest, vendor_signature FROM vendor_registration_proofs ORDER BY proof_digest",
      )
      .all()
  ).results;
  assert.deepEqual(
    proofs.map((p) => [p.proof_digest, p.vendor_signature]),
    [
      ["digest-active", "0xsig"],
      ["digest-recent", "0xsig"],
      ["digest-superseded", "0x"],
    ],
  );
  // Repeating the run changes nothing more.
  assert.deepEqual(
    Object.values(await runIdentityRetention({ db, client, now })),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  );
  // Payment operations are never touched.
  assert.equal(
    (await db.prepare("SELECT count(*) AS n FROM payment_operations").first())
      .n,
    0,
  );
});

test("supplier-proof retention moves past still-active proofs and failed chain reads", async (t) => {
  const { db } = await openTestD1(t);
  const addProof = async (id, verifiedAt) => {
    await db
      .prepare(
        "INSERT INTO vendor_proof_challenges (challenge_id,owner_address,vault_address,supplier_id,payee_id,vendor_key,payout_address,nonce,deadline,status,created_at,chain_id,payee_version) VALUES (?,'a',?,'s',?,'k','p','1',1,'verified',0,400,'4')",
      )
      .bind(id, vault, id)
      .run();
    await db
      .prepare(
        "INSERT INTO vendor_registration_proofs (proof_digest,challenge_id,owner_address,supplier_id,payee_id,vendor_key,payout_address,vendor_signature,payout_signature,verified_at) VALUES (?,?,'a','s','x','k','p','0xsig','0xpay',?)",
      )
      .bind(`digest-${id}`, id, verifiedAt)
      .run();
  };
  // 25 old proofs whose payee version is still active (5), ahead of one old
  // superseded proof and one whose chain read always fails.
  for (let i = 0; i < 25; i++)
    await addProof(`active-${i}`, now - 200 * DAY + i);
  await addProof("failing", now - 150 * DAY);
  await addProof("superseded", now - 100 * DAY);
  const client = {
    async readContract({ args }) {
      if (args[0] === "failing") throw new Error("rpc down");
      return args[0].startsWith("active")
        ? ["0x0", 5n, true, "0x0"]
        : ["0x0", 6n, true, "0x0"];
    },
  };
  const signature = async (id) =>
    (
      await db
        .prepare(
          "SELECT vendor_signature FROM vendor_registration_proofs WHERE proof_digest = ?",
        )
        .bind(`digest-${id}`)
        .first()
    ).vendor_signature;

  // Run 1 examines the 25 active proofs and clears nothing.
  const first = await runIdentityRetention({ db, client, now });
  assert.equal(first.proofSignatures, 0);
  assert.equal(await signature("superseded"), "0xsig");
  // Run 2 skips the 25 proofs checked minutes ago and reaches the failing
  // and superseded proofs.
  const reads = [];
  const counting = {
    readContract: (call) => (
      reads.push(call.args[0]),
      client.readContract(call)
    ),
  };
  const second = await runIdentityRetention({
    db,
    client: counting,
    now: now + 60_000,
  });
  assert.deepEqual(reads, ["failing", "superseded"]);
  assert.equal(second.proofSignatures, 1);
  assert.equal(await signature("superseded"), "0x");
  assert.equal(await signature("failing"), "0xsig");
  assert.equal(await signature("active-0"), "0xsig");
  // The failed read rotated to the back: once the chain answers, it is
  // retried after the proofs checked before it.
  client.readContract = async () => ["0x0", 6n, true, "0x0"];
  await runIdentityRetention({ db, client, now: now + DAY });
  assert.equal(await signature("active-24"), "0x");
  assert.equal(await signature("failing"), "0xsig");
  await runIdentityRetention({ db, client, now: now + 2 * DAY });
  assert.equal(await signature("failing"), "0x");
});

test("jobs retention clears proposal data 90 days after the last update", async (t) => {
  const { db } = await openTestD1(t, { database: "jobs" });
  for (const [id, updated] of [
    ["old", now - 91 * DAY],
    ["new", now - 5 * DAY],
  ])
    await db
      .prepare(
        "INSERT INTO payment_jobs (job_id,owner_address,chain_id,vault_address,operation_id,input_hash,status,proposal_json,result_json,created_at,updated_at) VALUES (?,'a',400,'v',?,'h','proposal-ready','{\"p\":1}','{\"r\":1}',0,?)",
      )
      .bind(id, id, updated)
      .run();
  assert.deepEqual(await runJobsRetention({ db, now }), { proposals: 1 });
  const rows = (
    await db
      .prepare(
        "SELECT job_id, proposal_json, input_hash FROM payment_jobs ORDER BY job_id",
      )
      .all()
  ).results;
  assert.deepEqual(rows, [
    { job_id: "new", proposal_json: '{"p":1}', input_hash: "h" },
    { job_id: "old", proposal_json: null, input_hash: "h" },
  ]);
});
