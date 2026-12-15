import { buildHostEnv } from "../server/local-hosts.mjs"
import { startWorkerHost } from "../server/local-worker-host.mjs"

// Usage: node web/scripts/local-worker-host.mjs <signer|relayer|jobs>
// Runs the hosted Worker for that role as a loopback process. Start the local
// D1 service first (npm run guardian:d1).
const role = process.argv[2]
const { port, env, workerPath } = buildHostEnv(role)
const worker = (await import(workerPath)).default
const server = startWorkerHost({ role, worker, env, port })
server.on("listening", () =>
  process.stdout.write(`${role} host ready on 127.0.0.1:${port}\n`)
)
server.on("error", (error) => {
  process.stderr.write(
    `${role} host failed to listen: ${error.code || "error"}\n`
  )
  process.exitCode = 1
})
