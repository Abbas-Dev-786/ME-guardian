import { createHash, randomUUID } from "node:crypto"
import { getAddress } from "viem"

// D1 counterpart of job-store.mjs with the same idempotency, lease and status
// rules. It uses the isolated jobs database migration.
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
  "held",
  "held-expired-unclosed",
  "held-declined",
  "held-expired",
  "expired-unsigned",
  "expired-signed",
  "reverted",
  "replaced",
  "dropped",
  "orphaned",
  "ambiguous",
  "unavailable",
  "failed",
  "cancelling",
  "cancelled",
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

  // With `vault`, a job is found only in the vault it was created for.
  async function get({ jobId, owner, vault }) {
    const normalizedOwner = getAddress(owner).toLowerCase()
    const row = vault
      ? await first(
          "SELECT * FROM payment_jobs WHERE job_id=? AND owner_address=? AND vault_address=?",
          jobId,
          normalizedOwner,
          getAddress(vault).toLowerCase()
        )
      : await first(
          "SELECT * FROM payment_jobs WHERE job_id=? AND owner_address=?",
          jobId,
          normalizedOwner
        )
    return row ? view(row) : null
  }

  return {
    // `limits` caps new jobs per owner and for everyone per UTC day. The caps
    // and the insert are one statement, so parallel requests cannot pass them.
    async create({ owner, chainId, vault, operationId, input, limits = null }) {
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
      const dayStart = new Date(now)
      dayStart.setUTCHours(0, 0, 0, 0)
      await run(
        `INSERT INTO payment_jobs
          (job_id,owner_address,chain_id,vault_address,operation_id,input_hash,status,created_at,updated_at)
          SELECT ?,?,?,?,?,?,'queued',?,?
          WHERE ? OR (
            (SELECT COUNT(*) FROM payment_jobs WHERE owner_address=? AND created_at>=?) < ?
            AND (SELECT COUNT(*) FROM payment_jobs WHERE created_at>=?) < ?)
          ON CONFLICT(owner_address,chain_id,vault_address,operation_id) DO NOTHING`,
        randomUUID(),
        normalizedOwner,
        chainId,
        normalizedVault,
        operationId,
        inputHash,
        now,
        now,
        limits ? 0 : 1,
        normalizedOwner,
        dayStart.getTime(),
        limits?.owner ?? 0,
        dayStart.getTime(),
        limits?.global ?? 0
      )
      const row = await first(
        `SELECT * FROM payment_jobs WHERE owner_address=? AND chain_id=?
          AND vault_address=? AND operation_id=?`,
        normalizedOwner,
        chainId,
        normalizedVault,
        operationId
      )
      if (!row)
        throw limits
          ? Object.assign(new Error("Daily model job limit reached"), {
              statusCode: 429,
            })
          : new Error("Payment job was not persisted")
      if (row.input_hash !== inputHash)
        throw Object.assign(new Error("Operation ID input conflict"), {
          code: "IDEMPOTENCY_CONFLICT",
        })
      return view(row)
    },
    get,
    // Read-only lookup by idempotency key. Never creates a row.
    async find({ owner, chainId, vault, operationId }) {
      const row = await first(
        `SELECT * FROM payment_jobs WHERE owner_address=? AND chain_id=?
          AND vault_address=? AND operation_id=?`,
        getAddress(owner).toLowerCase(),
        chainId,
        getAddress(vault).toLowerCase(),
        operationId
      )
      return row ? view(row) : null
    },
    async attachPaymentOperation(jobId, owner, paymentOperationId, vault) {
      const normalizedOwner = getAddress(owner).toLowerCase()
      if (!(await get({ jobId, owner, vault }))) return false
      await run(
        `UPDATE payment_jobs SET payment_operation_id=?,updated_at=?
          WHERE job_id=? AND owner_address=?`,
        paymentOperationId,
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
      { proposal, paymentOperationId, errorCode, result, leaseAt } = {}
    ) {
      if (!jobStatuses.has(status))
        throw new Error("Invalid payment job status")
      // With leaseAt, only the claimer that still holds the lease may write.
      const leaseGuard =
        leaseAt === undefined ? "" : " AND status='processing' AND updated_at=?"
      return (
        (await run(
          `UPDATE payment_jobs SET status=?,
            proposal_json=COALESCE(?,proposal_json),
            result_json=COALESCE(?,result_json),
            payment_operation_id=COALESCE(?,payment_operation_id),
            error_code=?,updated_at=? WHERE job_id=? AND owner_address=?${leaseGuard}`,
          status,
          proposal ? JSON.stringify(proposal) : null,
          result ? JSON.stringify(result) : null,
          paymentOperationId || null,
          errorCode || null,
          Date.now(),
          jobId,
          getAddress(owner).toLowerCase(),
          ...(leaseAt === undefined ? [] : [leaseAt])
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
