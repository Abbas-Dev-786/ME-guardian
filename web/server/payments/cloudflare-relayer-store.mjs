// D1 only holds the public transaction and the nonce reservation, never keys.
// A reservation survives lease expiry, and can only be resumed by the same
// operation. The token fences a worker that stopped before it persisted a raw
// transaction. A broadcast is permitted only after persistRaw succeeds.
export async function reserveRelayerNonce(
  db,
  {
    address,
    owner,
    operationId,
    pendingNonce,
    now = Date.now(),
    leaseMs = 120000,
  }
) {
  address = address.toLowerCase()
  owner = owner.toLowerCase()
  operationId = operationId.toLowerCase()
  const token = crypto.randomUUID()
  await db
    .prepare(
      `INSERT OR IGNORE INTO payment_relayer_state
    (relayer_address,next_nonce,updated_at) VALUES (?,'0',?)`
    )
    .bind(address, now)
    .run()
  const claim = await db
    .prepare(
      `UPDATE payment_relayer_state
    SET reserved_owner=?, reserved_operation=?, lease_token=?, lease_expires_at=?, updated_at=?
    WHERE relayer_address=?
      AND (reserved_operation IS NULL OR (reserved_operation=? AND reserved_owner=?))
      AND (lease_token IS NULL OR lease_expires_at<=?)
      AND NOT EXISTS (
        SELECT 1 FROM payment_operations p
        WHERE p.relayer_address=? AND p.signed_raw_tx IS NOT NULL
          AND p.status NOT IN ('confirmed-executed','confirmed-denied','held','held-expired-unclosed','held-declined','held-expired','reverted','cancelled')
          AND NOT (p.operation_id=? AND p.owner_address=?)
      )
    RETURNING *`
    )
    .bind(
      owner,
      operationId,
      token,
      now + leaseMs,
      now,
      address,
      operationId,
      owner,
      now,
      address,
      operationId,
      owner
    )
    .first()
  if (!claim) return null
  let nonce = claim.reserved_nonce
  if (nonce === null) {
    const next = BigInt(claim.next_nonce)
    const pending = BigInt(pendingNonce)
    nonce = (next > pending ? next : pending).toString()
    const allocated = await db
      .prepare(
        `UPDATE payment_relayer_state
      SET reserved_nonce=?, next_nonce=?, updated_at=?
      WHERE relayer_address=? AND lease_token=? AND reserved_nonce IS NULL
      RETURNING reserved_nonce`
      )
      .bind(nonce, (BigInt(nonce) + 1n).toString(), now, address, token)
      .first()
    if (!allocated) return null
  }
  return { address, owner, operationId, nonce, token }
}

export async function persistRaw(
  db,
  reservation,
  { raw, hash, vault, inputDigest, blockNumber, now = Date.now() }
) {
  const { address, owner, operationId, nonce, token } = reservation
  // A single batch commits the transaction identity before releasing the
  // reservation. The guard is repeated in each statement so an expired
  // holder can never overwrite a newer holder's signed transaction.
  const results = await db.batch([
    db
      .prepare(
        `UPDATE payment_operations SET relayer_address=?,relayer_nonce=?,
      broadcast_after_block=COALESCE(broadcast_after_block,?),
      submission_started_at=COALESCE(submission_started_at,?),
      tx_hash=?,signed_raw_tx=?,status='submission-unknown',updated_at=?
      WHERE operation_id=? AND owner_address=? AND status='relaying' AND tx_hash IS NULL
      AND EXISTS (SELECT 1 FROM payment_relayer_state WHERE relayer_address=?
        AND reserved_owner=? AND reserved_operation=? AND reserved_nonce=? AND lease_token=?)`
      )
      .bind(
        address,
        nonce,
        blockNumber,
        now,
        hash,
        raw,
        now,
        operationId,
        owner,
        address,
        owner,
        operationId,
        nonce,
        token
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO payment_operation_transactions
      (operation_id,owner_address,tx_hash,relayer_address,relayer_nonce,to_address,input_digest,transaction_kind,first_seen_at)
      SELECT ?,?,?,?,?,?,?,'original',? WHERE EXISTS
      (SELECT 1 FROM payment_operations WHERE operation_id=? AND owner_address=? AND tx_hash=? AND signed_raw_tx=?)`
      )
      .bind(
        operationId,
        owner,
        hash,
        address,
        nonce,
        vault.toLowerCase(),
        inputDigest.toLowerCase(),
        now,
        operationId,
        owner,
        hash,
        raw
      ),
    db
      .prepare(
        `UPDATE payment_relayer_state SET reserved_owner=NULL,reserved_operation=NULL,
      reserved_nonce=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=?
      WHERE relayer_address=? AND lease_token=? AND reserved_owner=? AND reserved_operation=?
      AND EXISTS (SELECT 1 FROM payment_operations WHERE operation_id=? AND owner_address=? AND tx_hash=? AND signed_raw_tx=?)`
      )
      .bind(
        now,
        address,
        token,
        owner,
        operationId,
        operationId,
        owner,
        hash,
        raw
      ),
  ])
  return (
    Number(results[0]?.meta?.changes) === 1 &&
    Number(results[2]?.meta?.changes) === 1
  )
}
