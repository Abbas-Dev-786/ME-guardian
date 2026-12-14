import { createHash, randomUUID } from "node:crypto"
import { getAddress } from "viem"

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function openJobStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS payment_jobs (
    job_id TEXT PRIMARY KEY,
    owner_address TEXT NOT NULL,
    chain_id INTEGER NOT NULL,
    vault_address TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    proposal_json TEXT,
    payment_operation_id TEXT,
    error_code TEXT,
    result_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(owner_address, chain_id, vault_address, operation_id)
  )`)
  const jobColumns = new Set(
    db
      .prepare("PRAGMA table_info(payment_jobs)")
      .all()
      .map((column) => column.name)
  )
  if (!jobColumns.has("result_json"))
    db.exec("ALTER TABLE payment_jobs ADD COLUMN result_json TEXT")

  return {
    create({ owner, chainId, vault, operationId, input }) {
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
      db.exec("BEGIN IMMEDIATE")
      try {
        const existing = db
          .prepare(
            `SELECT * FROM payment_jobs WHERE owner_address=? AND chain_id=?
              AND vault_address=? AND operation_id=?`
          )
          .get(normalizedOwner, chainId, normalizedVault, operationId)
        if (existing) {
          if (existing.input_hash !== inputHash) {
            const error = new Error("Operation ID input conflict")
            error.code = "IDEMPOTENCY_CONFLICT"
            throw error
          }
          db.exec("COMMIT")
          return view(existing)
        }
        const row = {
          job_id: randomUUID(),
          owner_address: normalizedOwner,
          chain_id: chainId,
          vault_address: normalizedVault,
          operation_id: operationId,
          input_hash: inputHash,
          status: "queued",
          proposal_json: null,
          payment_operation_id: null,
          error_code: null,
          created_at: now,
          updated_at: now,
        }
        db.prepare(
          `INSERT INTO payment_jobs
          (job_id,owner_address,chain_id,vault_address,operation_id,input_hash,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?, ?,?)`
        ).run(
          row.job_id,
          row.owner_address,
          row.chain_id,
          row.vault_address,
          row.operation_id,
          row.input_hash,
          row.status,
          now,
          now
        )
        db.exec("COMMIT")
        return view(row)
      } catch (error) {
        try {
          db.exec("ROLLBACK")
        } catch {}
        throw error
      }
    },
    get({ jobId, owner }) {
      const row = db
        .prepare(
          "SELECT * FROM payment_jobs WHERE job_id=? AND owner_address=?"
        )
        .get(jobId, getAddress(owner).toLowerCase())
      if (row?.payment_operation_id) {
        const operation = db
          .prepare(
            "SELECT status FROM payment_operations WHERE operation_id=? AND owner_address=?"
          )
          .get(row.payment_operation_id, row.owner_address)
        if (operation) {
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
          const status = paymentStatuses.has(operation.status)
            ? operation.status
            : "submitted"
          db.prepare(
            "UPDATE payment_jobs SET status=?,updated_at=? WHERE job_id=?"
          ).run(status, Date.now(), row.job_id)
          row.status = status
        }
      }
      return row ? view(row) : null
    },
    attachPaymentOperation(jobId, owner, paymentOperationId) {
      const normalizedOwner = getAddress(owner).toLowerCase()
      const operation = db
        .prepare(
          "SELECT status FROM payment_operations WHERE operation_id=? AND owner_address=?"
        )
        .get(paymentOperationId, normalizedOwner)
      if (!operation) return false
      const job = db
        .prepare(
          "SELECT job_id FROM payment_jobs WHERE job_id=? AND owner_address=?"
        )
        .get(jobId, normalizedOwner)
      if (!job) return false
      const status = [
        "confirmed-executed",
        "confirmed-denied",
        "reverted",
      ].includes(operation.status)
        ? operation.status
        : operation.status || "submitted"
      db.prepare(
        `UPDATE payment_jobs SET payment_operation_id=?,status=?,updated_at=?
        WHERE job_id=? AND owner_address=?`
      ).run(paymentOperationId, status, Date.now(), jobId, normalizedOwner)
      return true
    },
    claim(jobId, owner, { now = Date.now(), leaseMs = 120_000 } = {}) {
      const updateResult = db
        .prepare(
          `UPDATE payment_jobs SET status='processing',updated_at=?
          WHERE job_id=? AND owner_address=? AND
            (status='queued' OR (status='processing' AND updated_at<=?))`
        )
        .run(now, jobId, getAddress(owner).toLowerCase(), now - leaseMs)
      return Number(updateResult.changes) === 1
    },
    update(
      jobId,
      owner,
      status,
      { proposal, paymentOperationId, errorCode, result, leaseAt } = {}
    ) {
      const allowed = new Set([
        "queued",
        "processing",
        "proposal-ready",
        "refused",
        "invalid-output",
        "request-too-large",
        "provider-request-too-large",
        "provider-rate-limited",
        "provider-unavailable",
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
      if (!allowed.has(status)) throw new Error("Invalid payment job status")
      const leaseGuard =
        leaseAt === undefined ? "" : " AND status='processing' AND updated_at=?"
      const updateResult = db
        .prepare(
          `UPDATE payment_jobs SET status=?,
        proposal_json=COALESCE(?,proposal_json),
        result_json=COALESCE(?,result_json),
        payment_operation_id=COALESCE(?,payment_operation_id),
        error_code=?,updated_at=? WHERE job_id=? AND owner_address=?${leaseGuard}`
        )
        .run(
          status,
          proposal ? JSON.stringify(proposal) : null,
          result ? JSON.stringify(result) : null,
          paymentOperationId || null,
          errorCode || null,
          Date.now(),
          jobId,
          getAddress(owner).toLowerCase(),
          ...(leaseAt === undefined ? [] : [leaseAt])
        )
      return Number(updateResult.changes) === 1
    },
  }
}

function view(row) {
  return {
    jobId: row.job_id,
    owner: row.owner_address,
    chainId: row.chain_id,
    vault: row.vault_address,
    operationId: row.operation_id,
    status: row.status,
    proposal: row.proposal_json ? JSON.parse(row.proposal_json) : null,
    model: row.result_json ? JSON.parse(row.result_json) : null,
    paymentOperationId: row.payment_operation_id,
    errorCode: row.error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}
