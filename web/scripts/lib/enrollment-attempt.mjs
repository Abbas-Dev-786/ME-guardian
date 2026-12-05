export function enrollmentAttempt(
  issuance,
  epoch,
  timestamp,
  enrollmentRow,
  prefix
) {
  if (!issuance) return { refresh: true, prefix }
  const attemptPrefix = `${prefix}attempt ${issuance.claim.nonce} `
  if (enrollmentRow) return { refresh: false, prefix: attemptPrefix }
  const refresh =
    BigInt(issuance.claim.epoch) !== epoch ||
    BigInt(issuance.claim.expiresAt) <= timestamp
  return { refresh, prefix: refresh ? prefix : attemptPrefix }
}
