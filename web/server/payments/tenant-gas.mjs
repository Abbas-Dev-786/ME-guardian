// Daily relayer gas budgets: one per vault and one for all vaults together.
// Amounts are wei. A reservation is the most one transaction can cost; it is
// taken before a relayer nonce is reserved, so a tenant that has used its budget
// never holds the shared relayer. The ledger stores decimal strings, and SQLite
// adds them as 64-bit integers, which covers the D4 limits (3e10 and 1e12).

export const DEFAULT_TENANT_DAILY_WEI = 30_000_000_000n
export const DEFAULT_GLOBAL_DAILY_WEI = 1_000_000_000_000n
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

export function dayKey(now) {
  return new Date(now).toISOString().slice(0, 10)
}

function limit(value, fallback, name) {
  if (value === undefined || value === null || value === "") return fallback
  if (!/^[1-9][0-9]*$/.test(String(value)) || BigInt(value) > MAX_SAFE)
    throw new Error(`${name} must be a positive integer below 2^53`)
  return BigInt(value)
}

export function gasLimitsFromEnv(env) {
  return {
    tenant: limit(
      env.GUARDIAN_RELAYER_TENANT_DAILY_WEI,
      DEFAULT_TENANT_DAILY_WEI,
      "GUARDIAN_RELAYER_TENANT_DAILY_WEI"
    ),
    global: limit(
      env.GUARDIAN_RELAYER_GLOBAL_DAILY_WEI,
      DEFAULT_GLOBAL_DAILY_WEI,
      "GUARDIAN_RELAYER_GLOBAL_DAILY_WEI"
    ),
  }
}

// Reserves `amount` for the vault, once per operation. Returns true when the
// operation holds a reservation afterwards, false when a budget is used up.
export async function reserveTenantGas(
  db,
  { chainId, vault, operationId, owner, amount, limits, now = Date.now() }
) {
  if (amount <= 0n || amount > MAX_SAFE)
    throw new Error("Gas reservation amount is invalid")
  const key = vault.toLowerCase()
  const day = dayKey(now)
  const existing = await db
    .prepare(
      "SELECT gas_reserved_wei FROM payment_operations WHERE operation_id=? AND owner_address=?"
    )
    .bind(operationId.toLowerCase(), owner.toLowerCase())
    .first()
  if (existing?.gas_reserved_wei) return true
  const taken = await db
    .prepare(
      `INSERT INTO tenant_gas_ledger (chain_id,vault_address,day_key,reserved_wei,spent_wei)
       SELECT ?,?,?,?,'0'
       WHERE (SELECT COALESCE(SUM(CAST(reserved_wei AS INTEGER) + CAST(spent_wei AS INTEGER)),0) FROM tenant_gas_ledger WHERE chain_id=? AND day_key=?) + CAST(? AS INTEGER) <= CAST(? AS INTEGER)
         AND COALESCE((SELECT CAST(reserved_wei AS INTEGER) + CAST(spent_wei AS INTEGER) FROM tenant_gas_ledger WHERE chain_id=? AND vault_address=? AND day_key=?),0) + CAST(? AS INTEGER) <= CAST(? AS INTEGER)
       ON CONFLICT(chain_id,vault_address,day_key) DO UPDATE SET
         reserved_wei = CAST(CAST(tenant_gas_ledger.reserved_wei AS INTEGER) + CAST(excluded.reserved_wei AS INTEGER) AS TEXT)`
    )
    .bind(
      chainId,
      key,
      day,
      amount.toString(),
      chainId,
      day,
      amount.toString(),
      limits.global.toString(),
      chainId,
      key,
      day,
      amount.toString(),
      limits.tenant.toString()
    )
    .run()
  if (taken.meta.changes !== 1) return false
  // Mark the operation. If another attempt marked it first, give this back.
  const marked = await db
    .prepare(
      "UPDATE payment_operations SET gas_reserved_wei=?,gas_reserved_day=? WHERE operation_id=? AND owner_address=? AND gas_reserved_wei IS NULL"
    )
    .bind(
      amount.toString(),
      day,
      operationId.toLowerCase(),
      owner.toLowerCase()
    )
    .run()
  if (marked.meta.changes !== 1) {
    await db
      .prepare(
        "UPDATE tenant_gas_ledger SET reserved_wei = CAST(CAST(reserved_wei AS INTEGER) - CAST(? AS INTEGER) AS TEXT) WHERE chain_id=? AND vault_address=? AND day_key=?"
      )
      .bind(amount.toString(), chainId, key, day)
      .run()
  }
  return true
}

// Replaces an operation's reservation with what its transaction actually cost,
// once. Both statements run in one D1 batch: the ledger changes only while the
// operation is still unsettled, and the second statement marks it settled.
export async function settleTenantGas(
  db,
  { chainId, operationId, owner, spentWei }
) {
  if (typeof spentWei !== "bigint" || spentWei < 0n || spentWei > MAX_SAFE)
    throw new Error("Spent gas amount is invalid")
  const id = operationId.toLowerCase()
  const key = owner.toLowerCase()
  const unsettled =
    "SELECT 1 FROM payment_operations WHERE operation_id=? AND owner_address=? AND gas_reserved_wei IS NOT NULL AND gas_spent_wei IS NULL"
  const [ledger, marked] = await db.batch([
    db
      .prepare(
        `UPDATE tenant_gas_ledger SET
           reserved_wei = CAST(MAX(0, CAST(reserved_wei AS INTEGER) - (SELECT CAST(gas_reserved_wei AS INTEGER) FROM payment_operations WHERE operation_id=? AND owner_address=?)) AS TEXT),
           spent_wei = CAST(CAST(spent_wei AS INTEGER) + CAST(? AS INTEGER) AS TEXT)
         WHERE chain_id=?
           AND vault_address=(SELECT vault_address FROM payment_operations WHERE operation_id=? AND owner_address=?)
           AND day_key=(SELECT gas_reserved_day FROM payment_operations WHERE operation_id=? AND owner_address=?)
           AND EXISTS (${unsettled})`
      )
      .bind(id, key, spentWei.toString(), chainId, id, key, id, key, id, key),
    db
      .prepare(
        "UPDATE payment_operations SET gas_spent_wei=? WHERE operation_id=? AND owner_address=? AND gas_reserved_wei IS NOT NULL AND gas_spent_wei IS NULL"
      )
      .bind(spentWei.toString(), id, key),
  ])
  return ledger.meta.changes === 1 && marked.meta.changes === 1
}
