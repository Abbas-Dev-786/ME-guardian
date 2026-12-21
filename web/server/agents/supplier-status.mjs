import { getAddress, zeroAddress } from "viem"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { clientFor, credentialAccess, fail, respond, run } from "./v1.mjs"

// GET /api/v1/agent/suppliers/{displayId} (scope: status). What the
// credential's own vault records for one payee ID: whether it is approved and
// the payout address the vault would pay. Nothing else about the supplier, the
// other suppliers or the owner is read or returned.

const DISPLAY_ID = /^0x[0-9a-fA-F]{64}$/

export function supplierView(displayId, record) {
  const [payout, version, active] = record
  const known =
    active || BigInt(version) > 0n || getAddress(payout) !== zeroAddress
  if (!known)
    return {
      displayId,
      known: false,
      status: "unknown",
      approvedAddress: null,
      version: null,
    }
  return {
    displayId,
    known: true,
    status: active ? "active" : "inactive",
    // A revoked supplier has no approved address: payments to it are refused.
    approvedAddress: active ? getAddress(payout) : null,
    version: Number(version),
  }
}

export function supplierStatus(context, displayId) {
  return run(context, "status", async (credential) => {
    if (!DISPLAY_ID.test(displayId || ""))
      return fail(400, "Enter a 32-byte supplier ID (0x and 64 hex digits)")
    const client = clientFor(context.config, context.client)
    const access = await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client,
    })
    const id = displayId.toLowerCase()
    const record = await client.readContract({
      address: access.vault,
      abi: vaultAbi,
      functionName: "approvedPayees",
      args: [id],
    })
    return respond(supplierView(id, record))
  })
}
