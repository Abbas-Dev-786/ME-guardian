import { runMonitor } from "../server/monitor.mjs"

// Private Worker with no route: runs the health checks every five minutes and
// sends alerts (docs/phase4/alerting.md).
const worker = {
  async fetch() {
    return new Response("Not found", { status: 404 })
  },
  async scheduled(_event, env, context) {
    context.waitUntil(
      runMonitor(env)
        .then(({ problems, alerts }) =>
          console.log(
            "Monitor run",
            JSON.stringify({ problems: problems.length, alerts: alerts.length })
          )
        )
        .catch((error) =>
          console.error(
            "GUARDIAN ALERT",
            JSON.stringify({
              id: "monitor-delivery",
              severity: "critical",
              message: `Alert delivery failed (${error?.name || "error"}).`,
            })
          )
        )
    )
  },
}

export default worker
