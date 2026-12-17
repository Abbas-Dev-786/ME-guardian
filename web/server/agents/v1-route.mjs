import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { runtimeEnv } from "@/server/runtime-env.mjs"
import { respond } from "@/server/agents/v1.mjs"

// Runs a v1 agent handler with the hosted environment and configuration.
export async function runV1(request, handler, ...args) {
  let context
  try {
    const env = await runtimeEnv()
    context = { request, env: { ...process.env, ...env }, config: loadConfig() }
  } catch {
    return respond(
      { error: "Guardian is unavailable. Retry later.", code: "unavailable" },
      503
    )
  }
  return handler(context, ...args)
}
