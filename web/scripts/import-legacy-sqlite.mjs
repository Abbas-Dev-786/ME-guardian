import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
// The one deliberate node:sqlite use outside tests: reading the legacy local
// file is this tool's whole purpose. It opens the file read-only.
import { DatabaseSync } from "node:sqlite"
import { getPlatformProxy } from "wrangler"
import { createGatewayD1 } from "../server/d1/gateway-client.mjs"
import { importLegacyState } from "../server/d1/legacy-import.mjs"
import { applyPendingMigrations } from "../server/d1/migrations.mjs"

// Usage: start the local D1 service on fresh state, then run
//   node --env-file=.guardian/d1.env web/scripts/import-legacy-sqlite.mjs [--drop-invalid] [path]
// The legacy file is left untouched and stays the rollback copy.
const args = process.argv.slice(2)
const dropInvalidRows = args.includes("--drop-invalid")
const path = resolve(
  args.find((arg) => !arg.startsWith("--")) || ".guardian/identity.sqlite"
)
const url = process.env.GUARDIAN_D1_URL || "http://127.0.0.1:4320"
for (const name of [
  "GUARDIAN_D1_IDENTITY_TOKEN",
  "GUARDIAN_D1_JOBS_TOKEN",
  "GUARDIAN_D1_OPERATOR_TOKEN",
])
  if (!process.env[name]) throw new Error(`${name} is required`)

const databases = {
  identity: ["web/wrangler.jsonc", "GUARDIAN_IDENTITY_DB", "web/migrations"],
  jobs: [
    "web/cloudflare/payment-jobs-wrangler.jsonc",
    "GUARDIAN_JOBS_DB",
    "web/migrations-jobs",
  ],
  operator: [
    "web/cloudflare/operator-wrangler.jsonc",
    "GUARDIAN_OPERATOR_DB",
    "web/migrations-operator",
  ],
}

// Throwaway in-memory D1 with the same migrations, so every constraint is
// exercised before the real local state is touched.
async function rehearsalTargets() {
  const proxies = []
  const targets = {}
  for (const [name, [config, binding, migrations]] of Object.entries(
    databases
  )) {
    const proxy = await getPlatformProxy({
      configPath: resolve(config),
      persist: false,
      remoteBindings: false,
      envFiles: [],
    })
    proxies.push(proxy)
    targets[name] = proxy.env[binding]
    await applyPendingMigrations(
      targets[name],
      new URL(`${pathToFileURL(resolve(migrations)).href}/`)
    )
  }
  return {
    targets,
    dispose: () => Promise.allSettled(proxies.map((p) => p.dispose())),
  }
}

const fileDigest = () =>
  createHash("sha256").update(readFileSync(path)).digest("hex")
const before = fileDigest()
const source = new DatabaseSync(path, { readOnly: true, readBigInts: true })
let result
try {
  const rehearsal = await rehearsalTargets()
  try {
    await importLegacyState({
      source,
      targets: rehearsal.targets,
      dropInvalidRows,
    })
  } finally {
    await rehearsal.dispose()
  }
  result = await importLegacyState({
    source,
    dropInvalidRows,
    targets: Object.fromEntries(
      Object.keys(databases).map((database) => [
        database,
        createGatewayD1({
          url,
          token: process.env[`GUARDIAN_D1_${database.toUpperCase()}_TOKEN`],
          database,
        }),
      ])
    ),
  })
} finally {
  source.close()
}
if (fileDigest() !== before)
  throw new Error("The legacy file changed during import")
for (const { table, database, rows, dropped, digest } of result.report)
  process.stdout.write(
    `${database.padEnd(8)} ${table.padEnd(32)} rows=${String(rows).padStart(4)}${dropped ? ` dropped=${dropped}` : ""} sha256=${digest.slice(0, 16)}\n`
  )
process.stdout.write(
  `Skipped (transient): ${result.skipped.join(", ") || "none"}\nLegacy file unchanged (sha256 ${before.slice(0, 16)}).\n`
)
