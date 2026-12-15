import { getAddress } from "viem"
import { parseSiweMessage } from "viem/siwe"

// The local session database is trusted only after wallet-signature verification.
export async function readVerifiedSession(
  db,
  expectedOwner,
  config,
  now = Date.now(),
  { allowExpiredSession = false } = {}
) {
  const expected = getAddress(expectedOwner)
  const row = await db
    .prepare(
      `
    SELECT s.address, s.verified_at, s.expires_at AS session_expires,
           c.message, c.expires_at AS challenge_expires, c.consumed_at
    FROM owner_sessions s
    JOIN owner_challenges c ON c.id = s.challenge_id
    WHERE lower(s.address) = lower(?)
      AND (? = 1 OR s.expires_at > ?)
    ORDER BY s.verified_at DESC LIMIT 1
  `
    )
    .bind(expected, allowExpiredSession ? 1 : 0, now)
    .first()
  if (
    !row ||
    row.verified_at !== row.consumed_at ||
    row.verified_at >= row.challenge_expires
  ) {
    throw new Error("A current verified wallet session is required")
  }
  const parsed = parseSiweMessage(row.message)
  const origin = new URL(config.origin)
  if (
    getAddress(parsed.address) !== expected ||
    parsed.domain !== origin.host ||
    parsed.uri !== origin.href ||
    parsed.chainId !== config.chainId ||
    parsed.version !== "1" ||
    !parsed.nonce ||
    !parsed.issuedAt ||
    !parsed.expirationTime ||
    parsed.issuedAt.getTime() > row.verified_at ||
    parsed.expirationTime.getTime() !== row.challenge_expires
  ) {
    throw new Error("The stored challenge does not match this configuration")
  }
  return {
    address: expected,
    verifiedAt: row.verified_at,
    message: row.message,
  }
}
