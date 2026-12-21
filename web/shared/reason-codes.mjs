import reasonCodes from "./reason-codes.json" with { type: "json" }

// Stable name for a policy reason code, or null when the code is unknown.
export function reasonName(code) {
  if (code === null || code === undefined) return null
  return (
    reasonCodes.codes.find((item) => item.code === Number(code))?.name ?? null
  )
}

// Label and meaning for display, e.g. "Reason 10 RECIPIENT_MISMATCH".
export function describeReason(code) {
  const entry = reasonCodes.codes.find((item) => item.code === code)
  if (!entry) return { label: null, meaning: "No denial reason was recorded." }
  return { label: `Reason ${entry.code} ${entry.name}`, meaning: entry.meaning }
}
