import { startWorker } from "../../server/payments/worker-http.mjs"
import { openPaymentDatabase } from "../../server/payments/storage.mjs"
import { openJobStore } from "../../server/payments/job-store.mjs"
import { loadWorkerContext } from "../../server/payments/worker-config.mjs"
import { createJobsHandler } from "./handler.mjs"

const port = Number(process.env.GUARDIAN_JOBS_PORT || 4313)
if (!process.env.GROQ_API_KEY || !process.env.GUARDIAN_JOBS_AUTH_TOKEN)
  throw new Error("Job worker configuration is incomplete")
const context = await loadWorkerContext()
const database = openPaymentDatabase(context.root, context.statePath)
const jobs = openJobStore(database.db)

const worker = startWorker({
  role: "jobs",
  port,
  token: process.env.GUARDIAN_JOBS_AUTH_TOKEN,
  maxBodyBytes: 90000,
  handler: createJobsHandler({ context, jobs }),
})

for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => worker.close(() => process.exit(0)))
