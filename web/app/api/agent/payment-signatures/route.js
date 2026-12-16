import "server-only"
import { createHash } from "node:crypto"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { consumeBudget } from "@/server/identity/lookup-budget.mjs"
import { runtimeEnv } from "@/server/runtime-env.mjs"
import {
  SignatureRejected,
  submitAgentSignature,
} from "@/server/payments/agent-signature.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })

// A user-managed agent submits its signature for a payment the owner prepared.
// Body: { "requestHash": "0x...", "signature": "0x..." }.
export async function POST(request) {
  try {
    const text = await request.text()
    if (text.length > 1024) return json({ error: "Request too large" }, 413)
    let input
    try {
      input = JSON.parse(text)
    } catch {
      return json({ error: "Invalid JSON" }, 400)
    }
    const env = await runtimeEnv()
    // Unauthenticated: bound the work any one client can cause.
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
    const result = await submitAgentSignature({
      env: { ...process.env, ...env },
      config: loadConfig(),
      input,
    })
    return json(result)
  } catch (error) {
    if (error instanceof SignatureRejected)
      return json({ error: error.message }, error.status)
    console.error("Agent signature failed:", error?.name || "unknown")
    return json(
      {
        error: "The signature could not be relayed. Check the payment status.",
      },
      503
    )
  }
}
