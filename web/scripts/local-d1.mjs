import { mkdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { getPlatformProxy } from "wrangler"
import { startD1Gateway } from "../server/d1/gateway.mjs"
import { applyPendingMigrations } from "../server/d1/migrations.mjs"

// The only process that opens the local D1 state. Separate processes sharing
// that state fail with SQLITE_BUSY, so the app, the role processes and the
// operator scripts all reach it through the loopback gateway instead.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const port = Number(process.env.GUARDIAN_D1_PORT || 4320)
const identityToken = process.env.GUARDIAN_D1_IDENTITY_TOKEN
const jobsToken = process.env.GUARDIAN_D1_JOBS_TOKEN
const operatorToken = process.env.GUARDIAN_D1_OPERATOR_TOKEN
if (
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535 ||
  !identityToken ||
  !jobsToken ||
  !operatorToken
)
  throw new Error("Local D1 service configuration is incomplete")

const persist = { path: resolve(root, ".guardian", "d1-state") }
await mkdir(persist.path, { recursive: true })

async function open(configPath, binding, migrations) {
  const proxy = await getPlatformProxy({
    configPath: resolve(root, configPath),
    persist,
    remoteBindings: false,
    envFiles: [],
  })
  const db = proxy.env[binding]
  const applied = await applyPendingMigrations(
    db,
    new URL(`file:///${resolve(root, migrations).replaceAll("\\", "/")}/`)
  )
  return { proxy, db, applied }
}

const identity = await open(
  "web/wrangler.jsonc",
  "GUARDIAN_IDENTITY_DB",
  "web/migrations"
)
const jobs = await open(
  "web/cloudflare/payment-jobs-wrangler.jsonc",
  "GUARDIAN_JOBS_DB",
  "web/migrations-jobs"
)

const operator = await open(
  "web/cloudflare/operator-wrangler.jsonc",
  "GUARDIAN_OPERATOR_DB",
  "web/migrations-operator"
)

const server = startD1Gateway({
  port,
  databases: {
    identity: { db: identity.db, token: identityToken },
    jobs: { db: jobs.db, token: jobsToken },
    operator: { db: operator.db, token: operatorToken },
  },
})
server.on("listening", () =>
  process.stdout.write(
    `local D1 service ready on 127.0.0.1:${server.address().port} (migrations applied: identity ${identity.applied.length}, jobs ${jobs.applied.length}, operator ${operator.applied.length})\n`
  )
)
server.on("error", (error) => {
  process.stderr.write(
    `local D1 service failed to listen: ${error.code || "error"}\n`
  )
  process.exitCode = 1
})

async function stop() {
  server.close()
  await Promise.allSettled([
    identity.proxy.dispose(),
    jobs.proxy.dispose(),
    operator.proxy.dispose(),
  ])
  process.exit(0)
}
process.on("SIGINT", stop)
process.on("SIGTERM", stop)
