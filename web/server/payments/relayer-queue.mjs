import { getAddress } from "viem"
import { readPaymentReceipt } from "../verification/payment-receipt.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"

// The shared relayer keeps one unconfirmed transaction at a time (D4). Before
// relaying, record the outcome of any earlier operation whose transaction is
// already mined, so one tenant that never polls its payment status does not
// hold up the next tenant's payment. Only final, canonical outcomes are written;
// anything uncertain is left for the normal status read. The requesting
// tenant's own operations are left alone: within one vault the owner still
// reconciles the previous payment before the next one, as before.
export async function settleMinedRelays({
  env,
  client,
  chainId,
  confirmations,
  owner,
  vault,
  limit = 3,
}) {
  const db = env.GUARDIAN_IDENTITY_DB
  const { results } = await db
    .prepare(
      "SELECT operation_id, owner_address, vault_address, request_hash, tx_hash FROM payment_operations " +
        "WHERE signed_raw_tx IS NOT NULL AND tx_hash IS NOT NULL AND status IN ('submitted','confirming','submission-unknown') " +
        "AND NOT (owner_address = ? AND COALESCE(vault_address, '') = ?) ORDER BY updated_at LIMIT ?"
    )
    .bind(owner.toLowerCase(), vault.toLowerCase(), limit)
    .all()
  if (!results.length) return 0
  const platform = platformFromEnvironment(env, chainId)
  const legacy = env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, chainId)
    : null
  let settled = 0
  for (const row of results) {
    try {
      const vault = row.vault_address
        ? getAddress(row.vault_address)
        : platform.legacy?.vault
      if (!vault) continue
      const tenant = await verifyTenantVault(client, platform, vault)
      const deployment = deploymentForTenant(platform, legacy, tenant)
      const result = await readPaymentReceipt(
        client,
        deployment,
        row.tx_hash,
        confirmations
      )
      const final =
        ["confirmed-executed", "confirmed-denied", "held"].includes(
          result.status
        ) &&
        result.requestHash?.toLowerCase() === row.request_hash?.toLowerCase()
      if (!final && result.status !== "reverted") continue
      const changed = await db
        .prepare(
          "UPDATE payment_operations SET status=?,decision=COALESCE(?,decision),reason_code=COALESCE(?,reason_code),updated_at=? " +
            "WHERE operation_id=? AND owner_address=? AND tx_hash=? AND status IN ('submitted','confirming','submission-unknown')"
        )
        .bind(
          result.status,
          result.decision ?? null,
          result.reasonCode ?? null,
          Date.now(),
          row.operation_id,
          row.owner_address,
          row.tx_hash
        )
        .run()
      settled += changed.meta.changes
    } catch {
      // Left for the owner's status read.
    }
  }
  return settled
}
