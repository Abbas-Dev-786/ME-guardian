import { readdir, readFile } from "node:fs/promises"

// Splits a migration file into single statements. Migration files in this
// repository contain only plain statements (no triggers), so a semicolon at a
// line end is a safe boundary once comment lines are removed.
export function sqlStatements(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean)
}

export async function migrationNames(directory, only) {
  return (await readdir(directory))
    .filter((name) => name.endsWith(".sql"))
    .filter((name) => !only || only.includes(name))
    .sort()
}

// Applies each pending migration atomically with its bookkeeping row. The
// table name differs from Wrangler's `d1_migrations` on purpose: this applier
// serves only the local state owned by the local D1 service.
export async function applyPendingMigrations(db, directory, { only } = {}) {
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS guardian_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)"
    )
    .run()
  const applied = []
  for (const name of await migrationNames(directory, only)) {
    const done = await db
      .prepare("SELECT name FROM guardian_migrations WHERE name=?")
      .bind(name)
      .first()
    if (done) continue
    const statements = sqlStatements(
      await readFile(new URL(name, directory), "utf8")
    ).map((statement) => db.prepare(statement))
    statements.push(
      db
        .prepare(
          "INSERT INTO guardian_migrations (name, applied_at) VALUES (?,?)"
        )
        .bind(name, Date.now())
    )
    await db.batch(statements)
    applied.push(name)
  }
  return applied
}
