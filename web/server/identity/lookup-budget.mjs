import { getAddress } from "viem"

// Per-wallet request budget in one-minute windows. One wallet can use at most
// `limit` requests a minute, so it cannot exhaust the shared identity budget
// for other tenants. A single guarded statement keeps it exact under concurrency.
export const WALLET_LOOKUPS_PER_MINUTE = 6

export async function consumeWalletBudget(
  db,
  wallet,
  now = Date.now(),
  limit = WALLET_LOOKUPS_PER_MINUTE
) {
  const address = getAddress(wallet).toLowerCase()
  const windowStart = Math.floor(now / 60_000) * 60_000
  await db
    .prepare("DELETE FROM identity_lookup_budget WHERE window_start < ?")
    .bind(windowStart - 5 * 60_000)
    .run()
  const result = await db
    .prepare(
      "INSERT INTO identity_lookup_budget (wallet_address, window_start, requests) VALUES (?, ?, 1) " +
        "ON CONFLICT(wallet_address, window_start) DO UPDATE SET requests = requests + 1 WHERE requests < ?"
    )
    .bind(address, windowStart, limit)
    .run()
  return result.meta.changes === 1
}
