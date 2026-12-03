export async function lookupThroughIdentityService(service, input) {
  const response = await service.fetch(
    new Request("https://identity.internal/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15000),
    })
  )
  if (!response.ok) throw new Error("Identity service unavailable")
  const result = await response.json()
  if (
    ![
      "associated",
      "missing",
      "incomplete",
      "mismatch",
      "unavailable",
    ].includes(result.status)
  )
    throw new Error("Invalid identity result")
  return result
}
