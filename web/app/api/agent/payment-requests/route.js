import "server-only"
import { createHash } from "node:crypto"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { runtimeEnv } from "@/server/runtime-env.mjs"
import { consumeBudget } from "@/server/identity/lookup-budget.mjs"
import {
  AgentRequestRejected,
  handleAgentPaymentRequest,
} from "@/server/payments/agent-request.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })

// An external agent asks for a payment from its vault. See
// docs/phase4/agent-integration.md for the request format.
export async function POST(request) {
  try {
    const text = await request.text()
    if (text.length > 2048) return json({ error: "Request too large" }, 413)
    let input
    try {
      input = JSON.parse(text)
    } catch {
      return json({ error: "Invalid JSON" }, 400)
    }
    const env = await runtimeEnv()
    const ip = request.headers.get("cf-connecting-ip") || "local"
    if (
      !(await consumeBudget(
        env.GUARDIAN_IDENTITY_DB,
        `agent-ip:${createHash("sha256").update(ip).digest("hex")}`,
        Date.now(),
        30
      ))
    )
      return json({ error: "Too many requests. Try again in a minute." }, 429)
    return await handleAgentPaymentRequest({
      env: { ...process.env, ...env },
      config: loadConfig(),
      input,
    })
  } catch (error) {
    if (error instanceof AgentRequestRejected)
      return json({ error: error.message }, error.status)
    console.error("Agent payment request failed:", error?.name || "unknown")
    return json({ error: "The payment request could not be prepared." }, 503)
  }
}
