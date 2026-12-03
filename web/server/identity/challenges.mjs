import { randomBytes, randomUUID } from "node:crypto"
import { getAddress, verifyMessage } from "viem"
import { createSiweMessage } from "viem/siwe"

export function createChallenges(
  db,
  { origin, chainId, now = () => Date.now() }
) {
  const url = new URL(origin)
  if (url.origin !== origin) throw new Error("Invalid challenge origin")
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_challenges (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      message TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    )
  `)
  const insert = db.prepare(
    "INSERT INTO owner_challenges (id, address, message, expires_at) VALUES (?, ?, ?, ?)"
  )
  const find = db.prepare("SELECT * FROM owner_challenges WHERE id = ?")
  const consume = db.prepare(
    "UPDATE owner_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?"
  )

  function issueOwnerChallenge({ address, chainId: requestedChainId }) {
    if (requestedChainId !== chainId) throw new Error("Incorrect chain")
    const signer = getAddress(address)
    const issuedAt = now()
    const expiresAt = issuedAt + 300_000
    const id = randomUUID()
    const message = createSiweMessage({
      address: signer,
      chainId,
      domain: url.host,
      uri: url.href,
      version: "1",
      nonce: randomBytes(16).toString("hex"),
      issuedAt: new Date(issuedAt),
      expirationTime: new Date(expiresAt),
    })
    insert.run(id, signer, message, expiresAt)
    return { challengeId: id, message, expiresAt }
  }

  async function verifyOwnerChallenge({ challengeId, signature }) {
    const challenge = find.get(challengeId)
    const verifiedAt = now()
    if (
      !challenge ||
      challenge.consumed_at !== null ||
      challenge.expires_at <= verifiedAt
    ) {
      throw new Error("Challenge unavailable or expired")
    }
    const valid = await verifyMessage({
      address: challenge.address,
      message: challenge.message,
      signature,
    })
    if (!valid) throw new Error("Invalid challenge signature")
    const consumedAt = now()
    if (consume.run(consumedAt, challengeId, consumedAt).changes !== 1) {
      throw new Error("Challenge unavailable or expired")
    }
    return { address: challenge.address, verifiedAt: consumedAt }
  }

  return { issueOwnerChallenge, verifyOwnerChallenge }
}
