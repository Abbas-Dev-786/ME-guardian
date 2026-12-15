import { createHash } from "node:crypto"

// One-time copy of the legacy local SQLite state into the local D1 service.
// `source` is a read-only node:sqlite DatabaseSync opened with readBigInts;
// `targets` are D1 bindings. Nothing here prints or returns row values.

// Where each legacy table lives now. identity_requests is a 60-second
// rate-limit window, so it has no lasting value and is not copied.
export const tableTargets = {
  gate_private_state: "operator",
  payment_jobs: "jobs",
  gate_transactions: "identity",
  guardian_owner_settings: "identity",
  identity_observations: "identity",
  owner_challenges: "identity",
  owner_sessions: "identity",
  payment_operation_transactions: "identity",
  payment_operations: "identity",
  payment_relayer_state: "identity",
  vendor_proof_challenges: "identity",
  vendor_registration_proofs: "identity",
}
export const skippedTables = new Set(["identity_requests"])

const BATCH_ROWS = 50
const quote = (name) => `"${name.replaceAll('"', '""')}"`

function plainValue(table, column, value) {
  if (value === null || typeof value === "string") return value
  if (typeof value === "bigint") {
    if (
      value > BigInt(Number.MAX_SAFE_INTEGER) ||
      value < BigInt(Number.MIN_SAFE_INTEGER)
    )
      throw new Error(
        `${table}.${column} holds an integer D1 cannot keep exactly`
      )
    return Number(value)
  }
  if (typeof value === "number" && Number.isFinite(value)) return value
  throw new Error(
    `${table}.${column} holds a value type D1 import does not support`
  )
}

// Order-independent digest of a table's rows over the given columns.
export function rowsDigest(rows, columns) {
  const lines = rows
    .map((row) =>
      JSON.stringify(
        columns.map((column) => {
          const value = row[column]
          return typeof value === "bigint" ? Number(value) : (value ?? null)
        })
      )
    )
    .sort()
  return createHash("sha256").update(lines.join("\n")).digest("hex")
}

async function targetColumns(db, table) {
  const result = await db.prepare(`PRAGMA table_info(${quote(table)})`).all()
  return result.results.map((column) => ({
    name: column.name,
    notNull: Number(column.notnull) === 1,
  }))
}

// dropInvalidRows: rows that break a target NOT NULL rule are refused unless
// this is set, in which case they are left out and counted in the report.
export async function importLegacyState({
  source,
  targets,
  dropInvalidRows = false,
}) {
  const sourceTables = source
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all()
    .map((row) => row.name)
  const unknown = sourceTables.filter(
    (name) => !tableTargets[name] && !skippedTables.has(name)
  )
  if (unknown.length)
    throw new Error(`Legacy tables without a D1 home: ${unknown.join(", ")}`)

  // Validate everything before writing anything.
  const plan = []
  for (const table of sourceTables) {
    if (skippedTables.has(table)) continue
    const db = targets[tableTargets[table]]
    if (!db) throw new Error(`No ${tableTargets[table]} database for ${table}`)
    const columns = source
      .prepare(`PRAGMA table_info(${quote(table)})`)
      .all()
      .map((column) => column.name)
    const target = await targetColumns(db, table)
    const available = new Set(target.map((column) => column.name))
    const required = target
      .filter((column) => column.notNull)
      .map((column) => column.name)
    if (available.size === 0)
      throw new Error(
        `Target table ${table} is missing; apply migrations first`
      )
    const missing = columns.filter((column) => !available.has(column))
    if (missing.length)
      throw new Error(
        `Target ${table} lacks legacy columns: ${missing.join(", ")}`
      )
    const existing = await db
      .prepare(`SELECT COUNT(*) AS n FROM ${quote(table)}`)
      .first()
    if (Number(existing.n) !== 0)
      throw new Error(
        `Target ${table} is not empty; import only into fresh state`
      )
    const all = source
      .prepare(`SELECT ${columns.map(quote).join(",")} FROM ${quote(table)}`)
      .all()
    const isValid = (row) =>
      required.every(
        (column) => !columns.includes(column) || row[column] !== null
      )
    const rows = all.filter(isValid)
    const dropped = all.length - rows.length
    if (dropped && !dropInvalidRows)
      throw new Error(
        `${table} has ${dropped} row(s) with NULL in a NOT NULL column; rerun with --drop-invalid to leave them out`
      )
    const values = rows.map((row) =>
      columns.map((column) => plainValue(table, column, row[column]))
    )
    plan.push({ table, db, columns, rows, values, dropped })
  }

  const report = []
  for (const { table, db, columns, rows, values, dropped } of plan) {
    const insert = `INSERT INTO ${quote(table)} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`
    for (let start = 0; start < values.length; start += BATCH_ROWS)
      await db.batch(
        values
          .slice(start, start + BATCH_ROWS)
          .map((row) => db.prepare(insert).bind(...row))
      )
    const copied = (
      await db
        .prepare(`SELECT ${columns.map(quote).join(",")} FROM ${quote(table)}`)
        .all()
    ).results
    const sourceDigest = rowsDigest(rows, columns)
    const targetDigest = rowsDigest(copied, columns)
    if (copied.length !== rows.length || sourceDigest !== targetDigest)
      throw new Error(`Verification failed for ${table}`)
    report.push({
      table,
      database: tableTargets[table],
      rows: rows.length,
      dropped,
      digest: sourceDigest,
    })
  }
  return {
    report,
    skipped: sourceTables.filter((name) => skippedTables.has(name)),
  }
}
