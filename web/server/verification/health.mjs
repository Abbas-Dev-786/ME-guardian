// Check the public endpoints with known on-chain data. An HTTP 200 alone is
// insufficient: the receipt endpoint can report unavailable in its JSON.
export async function verificationProblems(env, { fetcher = fetch } = {}) {
  const origin = env.GUARDIAN_VERIFY_ORIGIN
  const hash = env.GUARDIAN_VERIFY_HEALTH_TX
  const vault = env.GUARDIAN_VERIFY_HEALTH_VAULT
  if (!origin && !hash && !vault) return []

  let base
  try {
    base = new URL(origin)
    if (
      base.protocol !== "https:" ||
      base.origin !== origin ||
      !/^0x[0-9a-f]{64}$/i.test(hash || "") ||
      !/^0x[0-9a-f]{40}$/i.test(vault || "") ||
      !Number.isSafeInteger(Number(env.EXPECTED_EVM_CHAIN_ID)) ||
      Number(env.EXPECTED_EVM_CHAIN_ID) <= 0
    )
      throw new Error("Invalid configuration")
  } catch {
    return [
      {
        id: "verification-configuration",
        severity: "critical",
        message: "Public verification health checks are misconfigured.",
      },
    ]
  }

  const checks = [
    {
      id: "verification-receipt",
      path: `/api/verify/decisions/${hash}`,
      valid: (body) =>
        body.status === "confirmed-denied" &&
        body.reasonCode === 10 &&
        body.transaction?.hash?.toLowerCase() === hash.toLowerCase(),
      degraded: (body) => body.readSource === "backup",
    },
    {
      id: "verification-vault",
      path: `/api/verify/vaults/${vault}/mandates`,
      valid: (body) =>
        body.chainId === Number(env.EXPECTED_EVM_CHAIN_ID) &&
        body.vault?.toLowerCase() === vault.toLowerCase() &&
        Array.isArray(body.mandates) &&
        typeof body.complete === "boolean",
      degraded: (body) => body.incompleteReason === "backup-cache",
    },
  ]
  const results = await Promise.all(
    checks.map(async ({ id, path, valid, degraded }) => {
      try {
        const response = await fetcher(new URL(path, base).href, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.json()
        if (!valid(body)) throw new Error("unexpected result")
        if (degraded(body)) throw new Error("using backup")
        return null
      } catch (error) {
        const detail = /^HTTP \d{3}$/.test(error?.message || "")
          ? error.message
          : ["unexpected result", "using backup"].includes(error?.message)
            ? error.message
            : "request failed"
        return {
          id,
          severity: "critical",
          message: `Public ${id === "verification-receipt" ? "receipt" : "vault mandate"} verification failed (${detail}).`,
        }
      }
    })
  )
  return results.filter(Boolean)
}
