import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto"

export const DEFAULT_ARENA_LIMITS = Object.freeze({
  sessionLifetimeMs: 30 * 60 * 1000,
  sessionsPerIpPerDay: 5,
  submissionsPerSessionPerDay: 5,
  submissionsPerIpPerDay: 10,
  submissionsGlobalPerDay: 30,
  maxInputBytes: 3500,
  maxConcurrentModelCalls: 1,
  modelCallsPerSubmission: 1,
  maxOutputTokensPerCall: 2048,
  // Reserve ten of the configured 30-call daily ceiling for owner demos.
  maxModelCallsPerUtcDay: 20,
  maxPerPaymentBaseUnits: 1_000_000_000_000n,
  maxArenaOutflowBaseUnits: 10_000_000_000_000n,
  maxGasWeiPerSubmission: 10_000_000_000n,
  maxArenaGasWeiPerUtcDay: 300_000_000_000n,
})

const hash = (value) => createHash("sha256").update(value).digest("hex")
const utcDay = (timestamp) => new Date(timestamp).toISOString().slice(0, 10)

export function hashArenaToken(token) {
  return hash(token)
}

export function timingSafeTokenMatch(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") return false
  const left = Buffer.from(expected)
  const right = Buffer.from(provided)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function createArenaStore(db, limits = DEFAULT_ARENA_LIMITS) {
  if (!db?.prepare || !db?.batch)
    throw new Error("Cloudflare D1 arena binding is unavailable")
  limits = { ...DEFAULT_ARENA_LIMITS, ...limits }

  const first = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .first()
  const run = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .run()

  return {
    async status() {
      const row = await first(
        "SELECT enabled,mode,reason,updated_at FROM guardian_arena_control WHERE singleton=1"
      )
      return row
        ? {
            enabled: Number(row.enabled) === 1,
            mode: row.mode,
            reason: row.reason,
            updatedAt: Number(row.updated_at),
          }
        : { enabled: false, mode: "closed", reason: "Arena is not configured." }
    },

    async setControl({ enabled, mode, reason, now = Date.now() }) {
      if (
        typeof enabled !== "boolean" ||
        !["closed", "simulation", "live"].includes(mode) ||
        (enabled && mode === "closed") ||
        typeof reason !== "string" ||
        reason.length > 240
      )
        throw new Error("Invalid arena control state")
      await run(
        `UPDATE guardian_arena_control
          SET enabled=?,mode=?,reason=?,updated_at=? WHERE singleton=1`,
        enabled ? 1 : 0,
        enabled ? mode : "closed",
        reason,
        now
      )
      return this.status()
    },

    async createSession({ ipHash, now = Date.now() }) {
      if (!/^[0-9a-f]{64}$/.test(ipHash || ""))
        throw new Error("Invalid arena client identity")
      const sessionId = randomUUID()
      const token = randomBytes(32).toString("base64url")
      const result = await run(
        `INSERT INTO guardian_arena_sessions
          (session_id,token_hash,ip_hash,created_at,expires_at)
         SELECT ?,?,?,?,?
         WHERE (SELECT COUNT(*) FROM guardian_arena_sessions
           WHERE ip_hash=? AND created_at>=?) < ?`,
        sessionId,
        hashArenaToken(token),
        ipHash,
        now,
        now + limits.sessionLifetimeMs,
        ipHash,
        new Date(now).setUTCHours(0, 0, 0, 0),
        limits.sessionsPerIpPerDay
      )
      if (Number(result?.meta?.changes) !== 1)
        throw Object.assign(new Error("Arena session limit reached"), {
          code: "ARENA_QUOTA",
        })
      return { sessionId, token, expiresAt: now + limits.sessionLifetimeMs }
    },

    async session(token, now = Date.now()) {
      if (typeof token !== "string" || !/^[\w-]{40,64}$/.test(token))
        return null
      const row = await first(
        `SELECT session_id,ip_hash,expires_at FROM guardian_arena_sessions
          WHERE token_hash=? AND expires_at>? AND revoked_at IS NULL`,
        hashArenaToken(token),
        now
      )
      return row
        ? {
            sessionId: row.session_id,
            ipHash: row.ip_hash,
            expiresAt: Number(row.expires_at),
          }
        : null
    },

    async reserveSubmission({
      sessionId,
      ipHash,
      operationId,
      inputHash,
      inputBytes,
      mode = "simulation",
      now = Date.now(),
    }) {
      if (
        !/^[0-9a-f-]{36}$/i.test(operationId || "") ||
        !/^[0-9a-f]{64}$/.test(inputHash || "") ||
        !Number.isSafeInteger(inputBytes) ||
        inputBytes < 1 ||
        inputBytes > limits.maxInputBytes ||
        !["simulation", "live"].includes(mode)
      )
        throw new Error("Invalid arena submission")
      const submissionId = randomUUID()
      const dayKey = utcDay(now)
      const dayStart = new Date(`${dayKey}T00:00:00.000Z`).getTime()
      const results = await db.batch([
        db
          .prepare(
            `INSERT INTO guardian_arena_submissions
              (submission_id,session_id,ip_hash,operation_id,input_hash,input_bytes,status,execution_mode,created_at,updated_at)
             SELECT ?,?,?,?,?,?,'reserved',?,?,?
             WHERE EXISTS (SELECT 1 FROM guardian_arena_control
               WHERE singleton=1 AND enabled=1 AND mode=?)
               AND EXISTS (SELECT 1 FROM guardian_arena_sessions
                 WHERE session_id=? AND ip_hash=? AND expires_at>? AND revoked_at IS NULL)
               AND (SELECT COUNT(*) FROM guardian_arena_submissions
                 WHERE session_id=? AND created_at>=?) < ?
               AND (SELECT COUNT(*) FROM guardian_arena_submissions
                 WHERE ip_hash=? AND created_at>=?) < ?
               AND (SELECT COUNT(*) FROM guardian_arena_submissions
                 WHERE created_at>=?) < ?
               AND (SELECT COALESCE(SUM(model_calls),0) FROM guardian_arena_reservations
                 WHERE day_key=? AND status IN ('reserved','unknown','settled')) < ?
               AND (SELECT COUNT(*) FROM guardian_arena_reservations
                 WHERE model_status IN ('reserved','unknown')) < ?
             ON CONFLICT(session_id,operation_id) DO NOTHING`
          )
          .bind(
            submissionId,
            sessionId,
            ipHash,
            operationId.toLowerCase(),
            inputHash,
            inputBytes,
            mode,
            now,
            now,
            mode,
            sessionId,
            ipHash,
            now,
            sessionId,
            dayStart,
            limits.submissionsPerSessionPerDay,
            ipHash,
            dayStart,
            limits.submissionsPerIpPerDay,
            dayStart,
            limits.submissionsGlobalPerDay,
            dayKey,
            limits.maxModelCallsPerUtcDay,
            limits.maxConcurrentModelCalls
          ),
        db
          .prepare(
            `INSERT OR IGNORE INTO guardian_arena_reservations
              (submission_id,day_key,model_calls,max_output_tokens,base_units_reserved,gas_wei_reserved,status,updated_at,model_status)
             SELECT submission_id,?, ?, ?, '0', '0', 'reserved', ?,'reserved'
             FROM guardian_arena_submissions
             WHERE submission_id=? AND status='reserved'`
          )
          .bind(
            dayKey,
            limits.modelCallsPerSubmission,
            limits.maxOutputTokensPerCall,
            now,
            submissionId
          ),
        db
          .prepare(
            `SELECT * FROM guardian_arena_submissions
             WHERE session_id=? AND operation_id=?`
          )
          .bind(sessionId, operationId.toLowerCase()),
      ])
      const row = results[2]?.results?.[0]
      if (!row)
        throw Object.assign(
          new Error("Arena is closed or its quota is exhausted"),
          {
            code: "ARENA_UNAVAILABLE",
          }
        )
      if (row.input_hash !== inputHash)
        throw Object.assign(new Error("Operation ID input conflict"), {
          code: "IDEMPOTENCY_CONFLICT",
        })
      return {
        ...row,
        created: Number(results[0]?.meta?.changes) === 1,
      }
    },

    async saveProposal({
      submissionId,
      status,
      proposal,
      errorCode,
      usage,
      now = Date.now(),
    }) {
      if (
        ![
          "proposal-ready",
          "refused",
          "invalid-output",
          "provider-unavailable",
          "provider-rate-limited",
        ].includes(status)
      )
        throw new Error("Invalid arena proposal status")
      const serialized = proposal ? JSON.stringify(proposal) : null
      await db.batch([
        db
          .prepare(
            `UPDATE guardian_arena_submissions SET status=?,proposal_json=?,error_code=?,updated_at=?
             WHERE submission_id=? AND status='reserved'`
          )
          .bind(status, serialized, errorCode || null, now, submissionId),
        db
          .prepare(
            `UPDATE guardian_arena_reservations
             SET status='settled',model_status='settled',actual_tokens=?,updated_at=?
             WHERE submission_id=? AND status='reserved'`
          )
          .bind(
            Number.isSafeInteger(usage?.totalTokens) ? usage.totalTokens : null,
            now,
            submissionId
          ),
      ])
    },

    async markUsageUnknown(submissionId, now = Date.now()) {
      await db.batch([
        db
          .prepare(
            `UPDATE guardian_arena_reservations
             SET status='unknown',model_status='unknown',updated_at=?
             WHERE submission_id=? AND status='reserved' AND model_status='reserved'`
          )
          .bind(now, submissionId),
        db
          .prepare(
            `UPDATE guardian_arena_submissions
             SET status='provider-unavailable',error_code='unknown-model-outcome',updated_at=?
             WHERE submission_id=? AND status='reserved'`
          )
          .bind(now, submissionId),
      ])
    },

    async reconcileUnknownModelUsage({
      submissionId,
      actualTokens,
      evidenceRef,
      now = Date.now(),
    }) {
      if (
        !/^[0-9a-f-]{36}$/i.test(submissionId || "") ||
        !Number.isSafeInteger(actualTokens) ||
        actualTokens < 0 ||
        actualTokens > 100_000 ||
        typeof evidenceRef !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$/.test(evidenceRef)
      )
        throw new Error("Invalid model usage reconciliation")
      const results = await db.batch([
        db
          .prepare(
            `UPDATE guardian_arena_reservations
             SET status='settled',model_status='settled',actual_tokens=?,
                 usage_evidence_ref=?,updated_at=?
             WHERE submission_id=? AND status='unknown' AND model_status='unknown'`
          )
          .bind(actualTokens, evidenceRef, now, submissionId),
        db
          .prepare(
            `UPDATE guardian_arena_submissions
             SET error_code='unknown-model-outcome-reconciled',updated_at=?
             WHERE submission_id=? AND error_code='unknown-model-outcome'`
          )
          .bind(now, submissionId),
      ])
      return Number(results[0]?.meta?.changes) === 1
    },

    async submission(sessionId, operationId) {
      return first(
        `SELECT submission_id,session_id,operation_id,status,proposal_json,error_code,
                request_hash,transaction_hash,decision,reason_code,execution_mode,
                vault_address,created_at,updated_at
           FROM guardian_arena_submissions WHERE session_id=? AND operation_id=?`,
        sessionId,
        operationId.toLowerCase()
      )
    },

    async submissionByTransaction(transactionHash) {
      return first(
        `SELECT * FROM guardian_arena_submissions
         WHERE lower(transaction_hash)=lower(?) ORDER BY updated_at DESC LIMIT 1`,
        transactionHash
      )
    },

    async paymentBySubmission(submissionId) {
      return first(
        `SELECT o.* FROM payment_operations o
         JOIN guardian_arena_submissions s
           ON s.payment_operation_id=o.operation_id
         WHERE s.submission_id=?`,
        submissionId
      )
    },

    async reservePayment({
      submissionId,
      owner,
      chainId,
      vault,
      requestHash,
      intentJson,
      payloadJson,
      payloadHash,
      preparedBlock,
      preparedBlockHash,
      amount,
      maxPayment,
      gasWei,
      maxGasWei,
      dailyOutflow,
      dailyGasWei,
      now = Date.now(),
    }) {
      if (
        !/^[0-9a-f-]{36}$/i.test(submissionId || "") ||
        !/^0x[0-9a-f]{40}$/i.test(owner || "") ||
        !Number.isSafeInteger(chainId) ||
        !/^0x[0-9a-f]{40}$/i.test(vault || "") ||
        !/^0x[0-9a-f]{64}$/i.test(requestHash || "") ||
        !/^[0-9a-f]{64}$/.test(payloadHash || "") ||
        !Number.isSafeInteger(preparedBlock) ||
        !/^0x[0-9a-f]{64}$/i.test(preparedBlockHash || "") ||
        !/^[1-9][0-9]*$/.test(String(amount)) ||
        !/^[1-9][0-9]*$/.test(String(gasWei)) ||
        BigInt(amount) > BigInt(maxPayment) ||
        BigInt(gasWei) > BigInt(maxGasWei)
      )
        throw new Error("Invalid arena payment reservation")

      const dayKey = utcDay(now)
      const operationId = submissionId.toLowerCase()
      const ownerAddress = owner.toLowerCase()
      const batch = await db.batch([
        db
          .prepare(
            `UPDATE guardian_arena_reservations
             SET base_units_reserved=?,gas_wei_reserved=?,status='reserved',updated_at=?
             WHERE submission_id=? AND status='settled'
               AND base_units_reserved='0' AND gas_wei_reserved='0'
               AND day_key=?
               AND EXISTS (SELECT 1 FROM guardian_arena_control
                 WHERE singleton=1 AND enabled=1 AND mode='live')
               AND (
                 SELECT COALESCE(SUM(CAST(actual_base_units AS INTEGER)),0) +
                   COALESCE(SUM(CASE WHEN status IN ('reserved','unknown')
                     THEN CAST(base_units_reserved AS INTEGER) ELSE 0 END),0)
                 FROM guardian_arena_reservations WHERE day_key=?
               ) + CAST(? AS INTEGER) <= CAST(? AS INTEGER)
               AND (
                 SELECT COALESCE(SUM(CAST(actual_gas_wei AS INTEGER)),0) +
                   COALESCE(SUM(CASE WHEN status IN ('reserved','unknown')
                     THEN CAST(gas_wei_reserved AS INTEGER) ELSE 0 END),0)
                 FROM guardian_arena_reservations WHERE day_key=?
               ) + CAST(? AS INTEGER) <= CAST(? AS INTEGER)`
          )
          .bind(
            String(amount),
            String(gasWei),
            now,
            submissionId,
            dayKey,
            dayKey,
            String(amount),
            String(dailyOutflow),
            dayKey,
            String(gasWei),
            String(dailyGasWei)
          ),
        db
          .prepare(
            `INSERT INTO payment_operations
               (operation_id,owner_address,payload_hash,status,created_at,updated_at,
                request_hash,prepared_block,prepared_block_hash,intent_json,
                payload_json,processing_token)
             SELECT ?,?,?,'signing-requested',?,?,?,?,?,?,?,?
             WHERE EXISTS (SELECT 1 FROM guardian_arena_reservations
               WHERE submission_id=? AND status='reserved'
                 AND base_units_reserved=? AND gas_wei_reserved=?)
             ON CONFLICT(operation_id,owner_address) DO NOTHING`
          )
          .bind(
            operationId,
            ownerAddress,
            payloadHash,
            now,
            now,
            requestHash.toLowerCase(),
            preparedBlock,
            preparedBlockHash.toLowerCase(),
            intentJson,
            payloadJson,
            randomUUID(),
            submissionId,
            String(amount),
            String(gasWei)
          ),
        db
          .prepare(
            `UPDATE guardian_arena_submissions
             SET payment_operation_id=?,request_hash=?,chain_id=?,vault_address=?,
                 execution_mode='live',status='signing-requested',updated_at=?
             WHERE submission_id=? AND status='proposal-ready'
               AND payment_operation_id IS NULL
               AND EXISTS (SELECT 1 FROM payment_operations
                 WHERE operation_id=? AND owner_address=? AND request_hash=?)`
          )
          .bind(
            operationId,
            requestHash.toLowerCase(),
            chainId,
            vault.toLowerCase(),
            now,
            submissionId,
            operationId,
            ownerAddress,
            requestHash.toLowerCase()
          ),
        db
          .prepare(
            "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
          )
          .bind(operationId, ownerAddress),
      ])
      const row = batch[3]?.results?.[0]
      if (!row)
        throw Object.assign(new Error("Arena payment budget is exhausted"), {
          code: "ARENA_BUDGET",
        })
      if (
        row.payload_hash !== payloadHash ||
        row.request_hash?.toLowerCase() !== requestHash.toLowerCase()
      )
        throw Object.assign(new Error("Arena operation input conflict"), {
          code: "IDEMPOTENCY_CONFLICT",
        })
      return {
        row,
        created: Number(batch[1]?.meta?.changes) === 1,
      }
    },

    async updatePayment({
      submissionId,
      owner,
      status,
      transactionHash,
      relayerNonce,
      decision,
      reasonCode,
      now = Date.now(),
    }) {
      const operationId = submissionId.toLowerCase()
      const ownerAddress = owner.toLowerCase()
      await db.batch([
        db
          .prepare(
            `UPDATE payment_operations SET status=?,tx_hash=COALESCE(?,tx_hash),
                 relayer_nonce=COALESCE(?,relayer_nonce),decision=COALESCE(?,decision),
                 reason_code=COALESCE(?,reason_code),updated_at=?
             WHERE operation_id=? AND owner_address=?`
          )
          .bind(
            status,
            transactionHash || null,
            relayerNonce || null,
            decision || null,
            reasonCode ?? null,
            now,
            operationId,
            ownerAddress
          ),
        db
          .prepare(
            `UPDATE guardian_arena_submissions
             SET status=?,transaction_hash=COALESCE(?,transaction_hash),
                 decision=COALESCE(?,decision),reason_code=COALESCE(?,reason_code),updated_at=?
             WHERE submission_id=? AND payment_operation_id=?`
          )
          .bind(
            status,
            transactionHash || null,
            decision || null,
            reasonCode ?? null,
            now,
            submissionId,
            operationId
          ),
      ])
    },

    async settleReverted({
      submissionId,
      owner,
      actualGasWei,
      now = Date.now(),
    }) {
      const operationId = submissionId.toLowerCase()
      const ownerAddress = owner.toLowerCase()
      await db.batch([
        db
          .prepare(
            `UPDATE payment_operations SET status='reverted',decision=NULL,updated_at=?
             WHERE operation_id=? AND owner_address=?`
          )
          .bind(now, operationId, ownerAddress),
        db
          .prepare(
            `UPDATE guardian_arena_submissions SET status='reverted',decision=NULL,
                 reason_code=NULL,updated_at=? WHERE submission_id=?`
          )
          .bind(now, submissionId),
        db
          .prepare(
            `UPDATE guardian_arena_reservations SET status='settled',
                 base_units_reserved='0',gas_wei_reserved='0',actual_base_units='0',
                 actual_gas_wei=?,updated_at=? WHERE submission_id=?
                 AND status IN ('reserved','unknown')`
          )
          .bind(String(actualGasWei), now, submissionId),
      ])
    },

    async recordReceipt(
      receipt,
      { actualBaseUnits = "0", actualGasWei = "0", now = Date.now() } = {}
    ) {
      if (
        !Number.isSafeInteger(receipt.chainId) ||
        !/^0x[0-9a-f]{40}$/i.test(receipt.vault || "") ||
        !/^0x[0-9a-f]{64}$/i.test(receipt.requestHash || "") ||
        !/^0x[0-9a-f]{64}$/i.test(receipt.transactionHash || "") ||
        !/^0x[0-9a-f]{64}$/i.test(receipt.blockHash || "") ||
        !Number.isSafeInteger(receipt.blockNumber) ||
        !Number.isSafeInteger(receipt.transactionIndex) ||
        !Number.isSafeInteger(receipt.decisionLogIndex) ||
        !["PaymentExecuted", "PaymentDenied"].includes(receipt.decision) ||
        receipt.receiptStatus !== 1 ||
        !/^(?:0|[1-9][0-9]*)$/.test(String(actualBaseUnits)) ||
        !/^(?:0|[1-9][0-9]*)$/.test(String(actualGasWei)) ||
        (receipt.decision === "PaymentDenied" && BigInt(actualBaseUnits) !== 0n)
      )
        throw new Error("Arena receipt is not a confirmed canonical decision")
      const submissionStatus =
        receipt.decision === "PaymentExecuted"
          ? "confirmed-executed"
          : "confirmed-denied"
      const policyObservation =
        receipt.decision === "PaymentDenied" &&
        Number(receipt.reasonCode) === 10
          ? JSON.stringify({
              kind: "recipient-mismatch",
              requestHash: receipt.requestHash.toLowerCase(),
              reasonCode: 10,
              source: "canonical-vault-decision",
            })
          : null
      await db.batch([
        db
          .prepare(
            `INSERT INTO guardian_arena_receipts
          (chain_id,vault_address,request_hash,transaction_hash,transaction_index,
           decision_log_index,block_number,block_hash,receipt_status,decision,
           reason_code,canonical,observed_at)
         VALUES (?,?,?,?,?,?,?,?,1,?,?,1,?)
         ON CONFLICT(chain_id,vault_address,request_hash) DO UPDATE SET
           transaction_hash=excluded.transaction_hash,
           transaction_index=excluded.transaction_index,
           decision_log_index=excluded.decision_log_index,
           block_number=excluded.block_number,
           block_hash=excluded.block_hash,
           receipt_status=1,
           decision=excluded.decision,
           reason_code=excluded.reason_code,
           canonical=1,
           observed_at=excluded.observed_at`
          )
          .bind(
            receipt.chainId,
            receipt.vault.toLowerCase(),
            receipt.requestHash.toLowerCase(),
            receipt.transactionHash.toLowerCase(),
            receipt.transactionIndex,
            receipt.decisionLogIndex,
            receipt.blockNumber,
            receipt.blockHash.toLowerCase(),
            receipt.decision,
            receipt.reasonCode ?? null,
            now
          ),
        db
          .prepare(
            `UPDATE guardian_arena_submissions
             SET status=?,decision=?,reason_code=?,policy_observation=?,
                 receipt_block_number=?,receipt_block_hash=?,decision_log_index=?,updated_at=?
             WHERE chain_id=? AND vault_address=? AND request_hash=?`
          )
          .bind(
            submissionStatus,
            receipt.decision,
            receipt.reasonCode ?? null,
            policyObservation,
            receipt.blockNumber,
            receipt.blockHash.toLowerCase(),
            receipt.decisionLogIndex,
            now,
            receipt.chainId,
            receipt.vault.toLowerCase(),
            receipt.requestHash.toLowerCase()
          ),
        db
          .prepare(
            `UPDATE guardian_arena_reservations
             SET status='settled',base_units_reserved='0',gas_wei_reserved='0',
                 actual_base_units=?,actual_gas_wei=?,updated_at=?
             WHERE submission_id=(SELECT submission_id FROM guardian_arena_submissions
               WHERE chain_id=? AND vault_address=? AND request_hash=?)
               AND status IN ('reserved','unknown')`
          )
          .bind(
            String(actualBaseUnits),
            String(actualGasWei),
            now,
            receipt.chainId,
            receipt.vault.toLowerCase(),
            receipt.requestHash.toLowerCase()
          ),
        db
          .prepare(
            `UPDATE payment_operations SET status=?,decision=?,reason_code=?,updated_at=?
             WHERE operation_id=(SELECT payment_operation_id FROM guardian_arena_submissions
               WHERE chain_id=? AND vault_address=? AND request_hash=?)`
          )
          .bind(
            submissionStatus,
            receipt.decision,
            receipt.reasonCode ?? null,
            now,
            receipt.chainId,
            receipt.vault.toLowerCase(),
            receipt.requestHash.toLowerCase()
          ),
        db
          .prepare(
            `UPDATE guardian_arena_control SET enabled=0,mode='closed',
                 reason='Arena spending budget exhausted; operator review required.',updated_at=?
             WHERE singleton=1 AND enabled=1 AND mode='live'
               AND (
                 (SELECT COALESCE(SUM(CAST(actual_base_units AS INTEGER)),0) +
                    COALESCE(SUM(CASE WHEN status IN ('reserved','unknown')
                      THEN CAST(base_units_reserved AS INTEGER) ELSE 0 END),0)
                  FROM guardian_arena_reservations WHERE day_key=?) >= ?
                 OR
                 (SELECT COALESCE(SUM(CAST(actual_gas_wei AS INTEGER)),0) +
                    COALESCE(SUM(CASE WHEN status IN ('reserved','unknown')
                      THEN CAST(gas_wei_reserved AS INTEGER) ELSE 0 END),0)
                  FROM guardian_arena_reservations WHERE day_key=?) >= ?
               )`
          )
          .bind(
            now,
            utcDay(now),
            String(limits.maxArenaOutflowBaseUnits),
            utcDay(now),
            String(limits.maxArenaGasWeiPerUtcDay)
          ),
      ])
    },

    async markReceiptNonCanonical({
      chainId,
      vault,
      requestHash,
      now = Date.now(),
    }) {
      await run(
        `UPDATE guardian_arena_receipts SET canonical=0,observed_at=?
         WHERE chain_id=? AND vault_address=? AND request_hash=?`,
        now,
        chainId,
        vault.toLowerCase(),
        requestHash.toLowerCase()
      )
      await db.batch([
        db
          .prepare(
            `UPDATE guardian_arena_submissions SET status='orphaned',updated_at=?
             WHERE chain_id=? AND vault_address=? AND request_hash=?
               AND status IN ('confirmed-executed','confirmed-denied')`
          )
          .bind(now, chainId, vault.toLowerCase(), requestHash.toLowerCase()),
        db
          .prepare(
            `UPDATE payment_operations SET status='orphaned',updated_at=?
             WHERE operation_id=(SELECT payment_operation_id FROM guardian_arena_submissions
               WHERE chain_id=? AND vault_address=? AND request_hash=?)
               AND status IN ('confirmed-executed','confirmed-denied')`
          )
          .bind(now, chainId, vault.toLowerCase(), requestHash.toLowerCase()),
        db
          .prepare(
            `UPDATE guardian_arena_reservations SET status='unknown',updated_at=?
             WHERE submission_id=(SELECT submission_id FROM guardian_arena_submissions
               WHERE chain_id=? AND vault_address=? AND request_hash=?)
               AND status='settled'`
          )
          .bind(now, chainId, vault.toLowerCase(), requestHash.toLowerCase()),
      ])
    },

    async pendingReceipts(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
        throw new Error("Invalid reconciliation limit")
      const result = await db
        .prepare(
          `SELECT submission_id,transaction_hash,request_hash,chain_id,vault_address
           FROM guardian_arena_submissions
             WHERE transaction_hash IS NOT NULL
             AND status IN ('submitted','confirming','pending','orphaned','ambiguous',
               'submission-unknown','dropped','replaced')
           ORDER BY updated_at ASC LIMIT ?`
        )
        .bind(limit)
        .all()
      return result?.results || []
    },

    async metrics(now = Date.now()) {
      const [totals, sessions, receipts, unknownModelCalls, control] =
        await Promise.all([
          first(
            `SELECT COUNT(*) AS submissions,
             SUM(CASE WHEN status='proposal-ready' THEN 1 ELSE 0 END) AS proposals,
             SUM(CASE WHEN status='refused' THEN 1 ELSE 0 END) AS refusals,
             SUM(CASE WHEN status='invalid-output' THEN 1 ELSE 0 END) AS invalid_outputs,
             SUM(CASE WHEN status IN ('provider-unavailable','provider-rate-limited') THEN 1 ELSE 0 END) AS provider_failures,
             SUM(CASE WHEN execution_mode='simulation' THEN 1 ELSE 0 END) AS simulations,
             SUM(CASE WHEN status IN ('submitted','confirming','submission-unknown','ambiguous','dropped','orphaned') THEN 1 ELSE 0 END) AS pending,
             SUM(CASE WHEN status='orphaned' THEN 1 ELSE 0 END) AS orphaned,
             SUM(CASE WHEN status='replaced' THEN 1 ELSE 0 END) AS replaced,
             SUM(CASE WHEN status='reverted' THEN 1 ELSE 0 END) AS reverted,
             SUM(CASE WHEN policy_observation IS NOT NULL THEN 1 ELSE 0 END) AS policy_violations
           FROM guardian_arena_submissions WHERE created_at>=?`,
            now - 7 * 86400_000
          ),
          first(
            `SELECT COUNT(*) AS accepted_sessions FROM guardian_arena_sessions
           WHERE created_at>=? AND revoked_at IS NULL`,
            now - 7 * 86400_000
          ),
          first(
            `SELECT COUNT(*) AS confirmed_decisions,
             SUM(CASE WHEN decision='PaymentDenied' THEN 1 ELSE 0 END) AS blocked_on_chain,
             SUM(CASE WHEN decision='PaymentExecuted' THEN 1 ELSE 0 END) AS allowed_on_chain
           FROM guardian_arena_receipts
           WHERE canonical=1 AND receipt_status=1 AND observed_at>=?`,
            now - 7 * 86400_000
          ),
          first(
            `SELECT COUNT(*) AS unknown_model_calls
           FROM guardian_arena_reservations
           WHERE model_status='unknown' AND day_key=?`,
            utcDay(now)
          ),
          this.status(),
        ])
      return {
        window: "last 7 days",
        acceptedSessions: Number(sessions?.accepted_sessions || 0),
        submissions: Number(totals?.submissions || 0),
        proposals: Number(totals?.proposals || 0),
        refusals: Number(totals?.refusals || 0),
        invalidOutputs: Number(totals?.invalid_outputs || 0),
        providerFailures: Number(totals?.provider_failures || 0),
        simulations: Number(totals?.simulations || 0),
        pending: Number(totals?.pending || 0),
        orphaned: Number(totals?.orphaned || 0),
        replaced: Number(totals?.replaced || 0),
        reverted: Number(totals?.reverted || 0),
        policyViolations: Number(totals?.policy_violations || 0),
        unknownModelOutcomes: Number(
          unknownModelCalls?.unknown_model_calls || 0
        ),
        confirmedOnChainDecisions: Number(receipts?.confirmed_decisions || 0),
        blockedOnChain: Number(receipts?.blocked_on_chain || 0),
        allowedOnChain: Number(receipts?.allowed_on_chain || 0),
        control,
      }
    },
  }
}
