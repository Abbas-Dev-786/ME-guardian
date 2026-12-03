import { randomBytes, randomUUID } from "node:crypto"
import { getAddress, verifyMessage } from "viem"
import { createSiweMessage } from "viem/siwe"

export function createCloudflareChallenges(
  store,
  { origin, chainId, now = () => Date.now() }
) {
  const url = new URL(origin)
  if (url.origin !== origin) throw new Error("Invalid challenge origin")
  return {
    async issueOwnerChallenge({ address, chainId: requestedChainId }) {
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
      await store.insert({ id, address: signer, message, expiresAt })
      return { challengeId: id, message, expiresAt }
    },
    async verifyOwnerChallenge({ challengeId, signature }) {
      const challenge = await store.find(challengeId)
      if (
        !challenge ||
        challenge.consumed_at !== null ||
        challenge.expires_at <= now()
      )
        throw new Error("Challenge unavailable or expired")
      if (
        !(await verifyMessage({
          address: challenge.address,
          message: challenge.message,
          signature,
        }))
      )
        throw new Error("Invalid challenge signature")
      const consumedAt = now()
      if (!(await store.consume(challengeId, consumedAt)))
        throw new Error("Challenge unavailable or expired")
      return { address: challenge.address, verifiedAt: consumedAt }
    },
  }
}
