// The platform stop switch (migration 0020). Missing table or row means
// "not paused", so older databases keep working; any read error is "paused",
// so a failure never lets a payment through.
export class PaymentsPaused extends Error {
  constructor(reason) {
    super(
      reason
        ? `Payments are paused by the operator: ${reason}`
        : "Payments are paused by the operator."
    )
    this.name = "PaymentsPaused"
    this.status = 503
  }
}

export async function paymentsPaused(db) {
  try {
    const row = await db
      .prepare(
        "SELECT payments_paused, reason FROM platform_control WHERE singleton = 1"
      )
      .first()
    return row?.payments_paused === 1 ? { reason: row.reason || null } : null
  } catch (error) {
    if (/no such table/i.test(String(error?.message))) return null
    return { reason: "the stop switch could not be read" }
  }
}

export async function requirePaymentsOpen(db) {
  const paused = await paymentsPaused(db)
  if (paused) throw new PaymentsPaused(paused.reason)
}
