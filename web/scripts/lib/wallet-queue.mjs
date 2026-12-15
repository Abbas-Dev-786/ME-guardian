import { randomUUID } from "node:crypto"
import { getAddress } from "viem"

export function matchesTransaction(expected, actual) {
  return (
    getAddress(actual.from) === getAddress(expected.from) &&
    (actual.to ? getAddress(actual.to) : null) ===
      (expected.to ? getAddress(expected.to) : null) &&
    actual.input.toLowerCase() === expected.data.toLowerCase() &&
    actual.value === BigInt(expected.value) &&
    BigInt(actual.nonce) === BigInt(expected.nonce)
  )
}

// Owner transactions prepared by the gate scripts and reviewed in the browser.
// `db` is a D1 binding; the table comes from migration 0012.
export function walletQueue(db, chainId, address) {
  const owner = getAddress(address)
  function decode(row) {
    return row
      ? {
          id: row.id,
          label: row.label,
          transaction: JSON.parse(row.payload),
          state: row.state,
          hash: row.hash,
        }
      : null
  }
  async function get(label) {
    return decode(
      await db
        .prepare(
          "SELECT * FROM gate_transactions WHERE chain=? AND owner=? AND label=?"
        )
        .bind(chainId, owner, label)
        .first()
    )
  }
  async function change(id, previous, next, hash = null) {
    const result = await db
      .prepare(
        "UPDATE gate_transactions SET state=?,hash=? WHERE chain=? AND owner=? AND id=? AND state=?"
      )
      .bind(next, hash, chainId, owner, id, previous)
      .run()
    return Number(result.meta.changes) === 1
  }
  return {
    get,
    async prepare(label, transaction) {
      if (getAddress(transaction.from) !== owner)
        throw new Error("Unexpected transaction signer")
      await db
        .prepare(
          "INSERT INTO gate_transactions (id,chain,owner,label,payload) VALUES (?,?,?,?,?) ON CONFLICT(chain,owner,label) DO NOTHING"
        )
        .bind(randomUUID(), chainId, owner, label, JSON.stringify(transaction))
        .run()
      const row = await get(label)
      if (
        row.transaction.data !== transaction.data ||
        row.transaction.to !== transaction.to ||
        row.transaction.value !== transaction.value
      )
        throw new Error("Existing operation has different calldata or value")
      return row
    },
    async pending() {
      return decode(
        await db
          .prepare(
            "SELECT * FROM gate_transactions WHERE chain=? AND owner=? AND state IN ('ready','reserved') ORDER BY rowid LIMIT 1"
          )
          .bind(chainId, owner)
          .first()
      )
    },
    reserve: (id) => change(id, "ready", "reserved"),
    rejected: (id) => change(id, "reserved", "ready"),
    async submitted(id, hash) {
      if (
        !/^0x[0-9a-f]{64}$/i.test(hash) ||
        !(await change(id, "reserved", "submitted", hash))
      )
        throw new Error("Hash could not be recorded")
    },
  }
}
