import { clientBudgetKey } from "./client-key.mjs"
import { consumeBudget } from "./identity/lookup-budget.mjs"
import { runtimeEnv } from "./runtime-env.mjs"

// Per-client limit for public, unauthenticated routes. Returns a 429 response
// when the client is over its budget, otherwise null. Fails open only when the
// database is unreachable, because the route itself then fails anyway.
export async function publicRateLimit(request, prefix, limit = 30) {
  try {
    const env = await runtimeEnv()
    if (!env.GUARDIAN_IDENTITY_DB) return null
    if (
      await consumeBudget(
        env.GUARDIAN_IDENTITY_DB,
        clientBudgetKey(request, prefix),
        Date.now(),
        limit
      )
    )
      return null
  } catch {
    return null
  }
  return Response.json(
    { error: "Too many requests. Try again in a minute." },
    { status: 429, headers: { "Cache-Control": "no-store" } }
  )
}
