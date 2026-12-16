import { retentionClient, runIdentityRetention } from "../server/retention.mjs"

// Private Worker with no route: applies the approved retention rules to the
// identity database once a day.
const worker = {
  async fetch() {
    return new Response("Not found", { status: 404 })
  },
  async scheduled(_event, env, context) {
    context.waitUntil(
      runIdentityRetention({
        db: env.GUARDIAN_IDENTITY_DB,
        client: retentionClient(env),
      })
        .then((result) => console.log("Retention run", JSON.stringify(result)))
        .catch((error) =>
          console.error("Retention run failed:", error?.name || "unknown")
        )
    )
  },
}

export default worker
