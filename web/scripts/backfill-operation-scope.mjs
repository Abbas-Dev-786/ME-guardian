import { readFile } from "node:fs/promises"
import { parsePlatformManifest } from "../server/vaults/platform.mjs"
import { backfillStatement } from "../server/vaults/backfill.mjs"

// Prints the one-off SQL that gives pre-Phase-2 payment operations their chain
// and vault (the legacy vault). Apply it with a short-lived D1 Edit token (D8):
//
//   node web/scripts/backfill-operation-scope.mjs deployments/platform-live-me.json > backfill.sql
//   npx wrangler d1 execute guardian-identity --remote --file backfill.sql
//
// Locally, `backfillOperationScope` in web/server/vaults/backfill.mjs runs the
// same statement through the D1 gateway.
const path = process.argv[2]
if (!path) throw new Error("Pass the platform manifest path")
const manifest = JSON.parse(await readFile(path, "utf8"))
const platform = parsePlatformManifest(manifest, manifest.chainId)
const { sql, params } = backfillStatement(platform)
const quoted = params.map((value) =>
  typeof value === "number"
    ? String(value)
    : `'${value.replace(/[^0-9a-fx]/g, "")}'`
)
let index = 0
process.stdout.write(sql.replace(/\?/g, () => quoted[index++]) + ";\n")
