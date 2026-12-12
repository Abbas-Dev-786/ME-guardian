import { mkdir, writeFile } from "node:fs/promises"

const apiKey = process.env.GROQ_API_KEY
const model = process.env.GUARDIAN_MODEL_ID
if (!apiKey || !model)
  throw new Error("Groq qualification environment is incomplete")

const response = await fetch(
  "https://api.groq.com/openai/v1/chat/completions",
  {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with OK." }],
      max_completion_tokens: 16,
      stream: false,
    }),
    signal: AbortSignal.timeout(30_000),
  }
)
const result = await response.json().catch(() => null)
if (!response.ok || !result?.usage)
  throw new Error(`Groq limit probe failed with HTTP ${response.status}`)

const headers = {
  requestsPerDayLimit: response.headers.get("x-ratelimit-limit-requests"),
  requestsPerDayRemaining: response.headers.get(
    "x-ratelimit-remaining-requests"
  ),
  tokensPerMinuteLimit: response.headers.get("x-ratelimit-limit-tokens"),
  tokensPerMinuteRemaining: response.headers.get(
    "x-ratelimit-remaining-tokens"
  ),
  resetRequests: response.headers.get("x-ratelimit-reset-requests"),
  resetTokens: response.headers.get("x-ratelimit-reset-tokens"),
}
if (
  !/^\d+$/.test(headers.requestsPerDayLimit || "") ||
  !/^\d+$/.test(headers.tokensPerMinuteLimit || "")
)
  throw new Error("Groq did not return the documented rate-limit headers")

const observedAtUtc = new Date().toISOString()
const evidence = {
  id: "GROQ-LIMITS-01",
  status: "PASS",
  observedAtUtc,
  model,
  method: "one synthetic Chat Completions request, max_completion_tokens=16",
  httpStatus: response.status,
  providerRequestId: result.id || null,
  usage: {
    inputTokens: result.usage.prompt_tokens,
    outputTokens: result.usage.completion_tokens,
    totalTokens: result.usage.total_tokens,
  },
  observedHeaders: headers,
  arenaBudget: {
    maxCallsPerUtcDay: 20,
    ownerDemoReserveCallsPerUtcDay: 10,
    combinedCallCeilingPerUtcDay: 30,
    maxConcurrentModelCalls: 1,
    maxInputBytesPerCall: 3500,
    maxOutputTokensPerCall: 2048,
  },
  notExposedByResponseHeaders: ["requestsPerMinute", "tokensPerDay"],
  apiKeyRecorded: false,
  promptOrCompletionRecorded: false,
}
await mkdir(new URL("../../evidence/model/", import.meta.url), {
  recursive: true,
})
await writeFile(
  new URL("../../evidence/model/groq-limits.json", import.meta.url),
  `${JSON.stringify(evidence, null, 2)}\n`
)
console.log(JSON.stringify(evidence))
