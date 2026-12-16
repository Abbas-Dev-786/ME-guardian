export async function lookupThroughIdentityService(service, input, token) {
  if (!service?.fetch || !/^[A-Za-z0-9_-]{32,256}$/.test(token || ""))
    throw new Error("Identity service unavailable")
  const response = await service.fetch(
    new Request("https://identity.internal/lookup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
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

// Asks the identity Worker to sign an enrollment claim. The Worker holds the
// issuer key, checks the wallet's vault on chain and runs the ME ID lookup
// itself; this caller only forwards a wallet and a vault.
export async function claimThroughIdentityService(service, input, token) {
  if (!service?.fetch || !/^[A-Za-z0-9_-]{32,256}$/.test(token || ""))
    throw new Error("Identity service unavailable")
  const response = await service.fetch(
    new Request("https://identity.internal/claim", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(60000),
    })
  )
  if (!response.ok) throw new Error("Identity service refused the claim")
  const result = await response.json()
  if (
    !result?.claim ||
    typeof result.signature !== "string" ||
    !/^0x[0-9a-fA-F]{130}$/.test(result.signature) ||
    result.observation?.status !== "associated"
  )
    throw new Error("Invalid claim response")
  return result
}
