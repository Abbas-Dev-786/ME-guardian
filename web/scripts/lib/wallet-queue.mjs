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

export function walletQueue(db, chainId, address) {
  const owner = getAddress(address)
  db.exec(`CREATE TABLE IF NOT EXISTS gate_transactions (
    id TEXT PRIMARY KEY, chain INTEGER NOT NULL, owner TEXT NOT NULL, label TEXT NOT NULL,
    payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', hash TEXT,
    UNIQUE(chain, owner, label))`)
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
  function get(label) {
    return decode(
      db
        .prepare(
          "SELECT * FROM gate_transactions WHERE chain=? AND owner=? AND label=?"
        )
        .get(chainId, owner, label)
    )
  }
  function change(id, previous, next, hash = null) {
    return (
      db
        .prepare(
          "UPDATE gate_transactions SET state=?,hash=? WHERE chain=? AND owner=? AND id=? AND state=?"
        )
        .run(next, hash, chainId, owner, id, previous).changes === 1
    )
  }
  return {
    get,
    prepare(label, transaction) {
      if (getAddress(transaction.from) !== owner)
        throw new Error("Unexpected transaction signer")
      db.prepare(
        "INSERT INTO gate_transactions (id,chain,owner,label,payload) VALUES (?,?,?,?,?) ON CONFLICT(chain,owner,label) DO NOTHING"
      ).run(randomUUID(), chainId, owner, label, JSON.stringify(transaction))
      const row = get(label)
      if (
        row.transaction.data !== transaction.data ||
        row.transaction.to !== transaction.to ||
        row.transaction.value !== transaction.value
      )
        throw new Error("Existing operation has different calldata or value")
      return row
    },
    pending() {
      return decode(
        db
          .prepare(
            "SELECT * FROM gate_transactions WHERE chain=? AND owner=? AND state IN ('ready','reserved') ORDER BY rowid LIMIT 1"
          )
          .get(chainId, owner)
      )
    },
    reserve: (id) => change(id, "ready", "reserved"),
    rejected: (id) => change(id, "reserved", "ready"),
    submitted(id, hash) {
      if (
        !/^0x[0-9a-f]{64}$/i.test(hash) ||
        !change(id, "reserved", "submitted", hash)
      )
        throw new Error("Hash could not be recorded")
    },
  }
}
