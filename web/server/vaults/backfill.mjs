import { getAddress } from "viem"

// Payment operations written before vaults were recorded have no chain or
// vault. They all belong to the legacy vault's owner and vault. This sets both
// columns on exactly those rows; running it again changes nothing.
export function backfillStatement(platform) {
  if (!platform.legacy) throw new Error("The platform has no legacy vault")
  return {
    sql: "UPDATE payment_operations SET chain_id = ?, vault_address = ? WHERE vault_address IS NULL AND owner_address = ?",
    params: [
      platform.chainId,
      getAddress(platform.legacy.vault).toLowerCase(),
      getAddress(platform.legacy.owner).toLowerCase(),
    ],
  }
}

export async function backfillOperationScope(db, platform) {
  const { sql, params } = backfillStatement(platform)
  const result = await db
    .prepare(sql)
    .bind(...params)
    .run()
  const left = await db
    .prepare(
      "SELECT count(*) AS n FROM payment_operations WHERE vault_address IS NULL"
    )
    .first()
  return { updated: result.meta.changes, withoutVault: Number(left.n) }
}
