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
    .prepare(
      "DELETE FROM identity_lookup_budget WHERE window_start < ? AND wallet_address LIKE '0x%'"
    )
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

// The same one-minute budget for any key, for example a hashed client IP on a
// public endpoint. Keys share the table with wallet budgets but never collide:
// wallet keys are addresses, other keys carry a prefix.
export async function consumeBudget(
  db,
  key,
  now = Date.now(),
  limit = 30,
  windowMs = 60_000
) {
  if (typeof key !== "string" || !/^[a-z-]+:[0-9a-f]{64}$/.test(key))
    throw new Error("Invalid budget key")
  const windowStart = Math.floor(now / windowMs) * windowMs
  const result = await db
    .prepare(
      "INSERT INTO identity_lookup_budget (wallet_address, window_start, requests) VALUES (?, ?, 1) " +
        "ON CONFLICT(wallet_address, window_start) DO UPDATE SET requests = requests + 1 WHERE requests < ?"
    )
    .bind(key, windowStart, limit)
    .run()
  return result.meta.changes === 1
}

const DAY = 86_400_000
const globalKey = (name) => `${name}:${"0".repeat(63)}1`

// One ME ID lookup costs money, so it is charged against three limits: the
// wallet's per-minute budget, the wallet's daily budget, and a daily budget
// for the whole platform. Fresh wallets cannot multiply past the global one.
export async function consumeMeLookup(
  db,
  wallet,
  now = Date.now(),
  { perWalletDay = 20, globalDay = 2000 } = {}
) {
  if (!(await consumeWalletBudget(db, wallet, now))) return false
  const address = wallet.toLowerCase().replace(/^0x/, "")
  if (
    !(await consumeBudget(
      db,
      `me-wallet-day:${address.padStart(64, "0")}`,
      now,
      perWalletDay,
      DAY
    ))
  )
    return false
  return consumeBudget(db, globalKey("me-global-day"), now, globalDay, DAY)
}
