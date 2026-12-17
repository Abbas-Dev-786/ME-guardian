import { runMonitor } from "../server/monitor.mjs"
import { retentionClient, runIdentityRetention } from "../server/retention.mjs"

// The one scheduled Worker per environment (the Workers Free plan allows five
// cron triggers per account). Every five minutes it runs the health checks
// and asks the relayer to cancel stuck payments; once a day it runs retention.
// It holds no private key: the relayer and jobs Workers do their own work
// behind their service bindings and bearer tokens.

const callService = async (binding, token, path) => {
  if (!binding?.fetch || !token) throw new Error(`${path} is not configured`)
  const response = await binding.fetch(`https://guardian.internal${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  })
  if (!response.ok) throw new Error(`${path} returned ${response.status}`)
  return response.json()
}

const isDailyRun = (date) =>
  date.getUTCHours() === 3 && date.getUTCMinutes() < 5

export async function runOps(env, { now = Date.now() } = {}) {
  const tasks = {
    monitor: () => runMonitor(env, { now }),
    cancelStuck: () =>
      callService(
        env.GUARDIAN_RELAYER,
        env.GUARDIAN_RELAYER_SERVICE_TOKEN,
        "/cancel-stuck"
      ),
  }
  if (isDailyRun(new Date(now))) {
    tasks.identityRetention = () =>
      runIdentityRetention({
        db: env.GUARDIAN_IDENTITY_DB,
        client: retentionClient(env),
        now,
      })
    tasks.jobsRetention = () =>
      callService(
        env.GUARDIAN_JOBS,
        env.GUARDIAN_JOBS_SERVICE_TOKEN,
        "/retention"
      )
  }
  const results = {}
  for (const [name, task] of Object.entries(tasks)) {
    try {
      results[name] = await task()
    } catch (error) {
      results[name] = { error: error?.name || "error" }
      console.error(
        "GUARDIAN ALERT",
        JSON.stringify({
          id: `ops-${name}`,
          severity: "critical",
          message: `Scheduled task ${name} failed (${error?.message || "error"}).`,
        })
      )
    }
  }
  return results
}

const worker = {
  async fetch() {
    return new Response("Not found", { status: 404 })
  },
  async scheduled(event, env, context) {
    context.waitUntil(
      runOps(env, { now: event.scheduledTime }).then((results) =>
        console.log(
          "Ops run",
          JSON.stringify(
            Object.fromEntries(
              Object.entries(results).map(([name, value]) => [
                name,
                value?.error ? "failed" : "ok",
              ])
            )
          )
        )
      )
    )
  },
}

export default worker
