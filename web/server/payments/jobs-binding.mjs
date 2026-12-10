// Calls the private jobs Worker through the app's GUARDIAN_JOBS service
// binding. Mirrors callWorker's error contract so jobError maps statuses alike.
export async function callJobsBinding(
  binding,
  token,
  payload,
  timeoutMs = 60000
) {
  if (typeof binding?.fetch !== "function" || !token)
    throw new Error("Payment worker is not configured")
  const response = await binding.fetch("https://jobs/jobs", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok)
    throw Object.assign(
      new Error(result.error || "Payment worker rejected the operation"),
      { statusCode: response.status }
    )
  return result
}
