import { createHash, randomUUID } from "node:crypto"
import { getAddress } from "viem"

// D1 counterpart of job-store.mjs with the same idempotency, lease and status
// rules. The table comes from migrations/0005_payment_jobs.sql.
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

const paymentStatuses = new Set([
  "queued",
  "processing",
  "signing-requested",
  "signed",
  "relaying",
  "submission-unknown",
  "submitted",
  "confirming",
  "confirmed-executed",
  "confirmed-denied",
  "reverted",
  "replaced",
  "dropped",
  "orphaned",
  "ambiguous",
  "unavailable",
  "failed",
])

const jobStatuses = new Set([
  ...paymentStatuses,
  "proposal-ready",
  "refused",
  "invalid-output",
  "request-too-large",
  "provider-request-too-large",
  "provider-rate-limited",
  "provider-unavailable",
])

export function openD1JobStore(binding) {
  if (!binding?.prepare) throw new Error("Payment job database unavailable")
  const first = (sql, ...args) =>
    binding
      .prepare(sql)
      .bind(...args)
      .first()
  const run = async (sql, ...args) =>
    Number(
      (
        await binding
          .prepare(sql)
          .bind(...args)
          .run()
      )?.meta?.changes ?? 0
    )

  async function get({ jobId, owner }) {
    const normalizedOwner = getAddress(owner).toLowerCase()
    // One statement copies the linked payment status, so overlapping polls
    // cannot write an older status after a newer one.
    await run(
      `UPDATE payment_jobs SET
        status=(SELECT CASE WHEN o.status IN (${[...paymentStatuses]
          .map(() => "?")
          .join(",")}) THEN o.status ELSE 'submitted' END
          FROM payment_operations o
          WHERE o.operation_id=payment_jobs.payment_operation_id
            AND o.owner_address=payment_jobs.owner_address),
        updated_at=?
      WHERE job_id=? AND owner_address=? AND payment_operation_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM payment_operations o
          WHERE o.operation_id=payment_jobs.payment_operation_id
            AND o.owner_address=payment_jobs.owner_address)`,
      ...paymentStatuses,
      Date.now(),
      jobId,
      normalizedOwner
    )
    const row = await first(
      "SELECT * FROM payment_jobs WHERE job_id=? AND owner_address=?",
      jobId,
      normalizedOwner
    )
    return row ? view(row) : null
  }

  return {
    async create({ owner, chainId, vault, operationId, input }) {
      if (
        !Number.isSafeInteger(chainId) ||
        chainId < 1 ||
        typeof operationId !== "string" ||
        operationId.length < 1 ||
        operationId.length > 128 ||
        !input ||
        typeof input !== "object"
      )
        throw new Error("Invalid payment job")
      const normalizedOwner = getAddress(owner).toLowerCase()
      const normalizedVault = getAddress(vault).toLowerCase()
      const inputHash = digest(input)
      const now = Date.now()
      // D1 has no interactive transactions. The unique key makes concurrent
      // inserts converge on one row; every caller then reads that row.
      await run(
        `INSERT INTO payment_jobs
          (job_id,owner_address,chain_id,vault_address,operation_id,input_hash,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'queued',?,?)
          ON CONFLICT(owner_address,chain_id,vault_address,operation_id) DO NOTHING`,
        randomUUID(),
        normalizedOwner,
        chainId,
        normalizedVault,
        operationId,
        inputHash,
        now,
        now
      )
      const row = await first(
        `SELECT * FROM payment_jobs WHERE owner_address=? AND chain_id=?
          AND vault_address=? AND operation_id=?`,
        normalizedOwner,
        chainId,
        normalizedVault,
        operationId
      )
      if (!row) throw new Error("Payment job was not persisted")
      if (row.input_hash !== inputHash)
        throw Object.assign(new Error("Operation ID input conflict"), {
          code: "IDEMPOTENCY_CONFLICT",
        })
      return view(row)
    },
    get,
    async attachPaymentOperation(jobId, owner, paymentOperationId) {
      const normalizedOwner = getAddress(owner).toLowerCase()
      const operation = await first(
        "SELECT status FROM payment_operations WHERE operation_id=? AND owner_address=?",
        paymentOperationId,
        normalizedOwner
      )
      if (!operation) return false
      const job = await first(
        "SELECT job_id FROM payment_jobs WHERE job_id=? AND owner_address=?",
        jobId,
        normalizedOwner
      )
      if (!job) return false
      await run(
        `UPDATE payment_jobs SET payment_operation_id=?,status=?,updated_at=?
          WHERE job_id=? AND owner_address=?`,
        paymentOperationId,
        operation.status || "submitted",
        Date.now(),
        jobId,
        normalizedOwner
      )
      return true
    },
    async claim(jobId, owner, { now = Date.now(), leaseMs = 120_000 } = {}) {
      return (
        (await run(
          `UPDATE payment_jobs SET status='processing',updated_at=?
            WHERE job_id=? AND owner_address=? AND
              (status='queued' OR (status='processing' AND updated_at<=?))`,
          now,
          jobId,
          getAddress(owner).toLowerCase(),
          now - leaseMs
        )) === 1
      )
    },
    async update(
      jobId,
      owner,
      status,
      { proposal, paymentOperationId, errorCode, result } = {}
    ) {
      if (!jobStatuses.has(status))
        throw new Error("Invalid payment job status")
      return (
        (await run(
          `UPDATE payment_jobs SET status=?,
            proposal_json=COALESCE(?,proposal_json),
            result_json=COALESCE(?,result_json),
            payment_operation_id=COALESCE(?,payment_operation_id),
            error_code=?,updated_at=? WHERE job_id=? AND owner_address=?`,
          status,
          proposal ? JSON.stringify(proposal) : null,
          result ? JSON.stringify(result) : null,
          paymentOperationId || null,
          errorCode || null,
          Date.now(),
          jobId,
          getAddress(owner).toLowerCase()
        )) === 1
      )
    },
  }
}

function view(row) {
  return {
    jobId: row.job_id,
    owner: row.owner_address,
    chainId: Number(row.chain_id),
    vault: row.vault_address,
    operationId: row.operation_id,
    status: row.status,
    proposal: row.proposal_json ? JSON.parse(row.proposal_json) : null,
    model: row.result_json ? JSON.parse(row.result_json) : null,
    paymentOperationId: row.payment_operation_id,
    errorCode: row.error_code,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}
