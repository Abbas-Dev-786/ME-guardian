import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }

// A prepared payment that the agent never signed ends at its intent deadline.
// The vault refuses an intent once block.timestamp >= deadline, and a later
// block never has an earlier timestamp, so after that no signature can make
// it pay. The operation then becomes `expired-unsigned`: final, nothing was
// sent and no funds moved. The owner starts a new payment (a new operation
// ID) to try again.
//
// It is expired only if the intent's nonce is still unused on chain. A used
// nonce means the signed intent reached the vault some other way (for example
// the agent submitted it directly); the request-hash recovery records that
// decision instead.

export const EXPIRED_UNSIGNED = "expired-unsigned"

export function unsignedDeadline(row) {
  if (row?.status !== "signing-requested" || row.signature || !row.intent_json)
    return null
  return BigInt(JSON.parse(row.intent_json).deadline)
}

// `db` is the owner-state wrapper (prepare(sql).get(...args)). `chainNow` is
// the latest block timestamp in seconds, when the caller already has it.
export async function expireIfUnsigned({ db, row, client, vault, chainNow }) {
  const deadline = unsignedDeadline(row)
  if (deadline === null) return row
  const now =
    chainNow ??
    BigInt((await client.getBlock({ blockTag: "latest" })).timestamp)
  if (now < deadline) return row
  const intent = JSON.parse(row.intent_json)
  const used = await client.readContract({
    address: vault,
    abi: vaultAbi,
    functionName: "usedNonces",
    args: [BigInt(intent.agentId), BigInt(intent.nonce)],
  })
  if (used) return row
  // The same conditions as the signature claim, so exactly one of "signed"
  // and "expired" wins a race between them.
  const expired = await db
    .prepare(
      "UPDATE payment_operations SET status='expired-unsigned',status_detail=?,updated_at=? WHERE operation_id=? AND owner_address=? AND status='signing-requested' AND signature IS NULL RETURNING *"
    )
    .get(
      "The agent did not sign before the intent deadline. Nothing was sent.",
      Date.now(),
      row.operation_id,
      row.owner_address
    )
  return (
    expired ??
    (await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(row.operation_id, row.owner_address))
  )
}

// A signed operation can expire only while no relayer transaction or nonce has
// been reserved. The conditional update races safely with a relay claim.
export async function expireSignedUnbroadcast({ db, row, client, vault }) {
  if (
    row?.status !== "signed" ||
    !row.signature ||
    row.signed_raw_tx ||
    (row.relayer_nonce !== null && row.relayer_nonce !== undefined) ||
    !row.intent_json
  )
    return row
  const intent = JSON.parse(row.intent_json)
  const now = BigInt((await client.getBlock({ blockTag: "latest" })).timestamp)
  if (now < BigInt(intent.deadline)) return row
  const used = await client.readContract({
    address: vault,
    abi: vaultAbi,
    functionName: "usedNonces",
    args: [BigInt(intent.agentId), BigInt(intent.nonce)],
  })
  if (used) return row
  return (
    (await db
      .prepare(
        "UPDATE payment_operations SET status='expired-signed',status_detail=?,updated_at=? WHERE operation_id=? AND owner_address=? AND status='signed' AND signature IS NOT NULL AND signed_raw_tx IS NULL AND relayer_nonce IS NULL RETURNING *"
      )
      .get(
        "The signed request expired before a transaction was reserved.",
        Date.now(),
        row.operation_id,
        row.owner_address
      )) ||
    (await db
      .prepare(
        "SELECT * FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(row.operation_id, row.owner_address))
  )
}
