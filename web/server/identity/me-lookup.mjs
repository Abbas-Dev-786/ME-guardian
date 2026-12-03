import { createHash, randomBytes } from "node:crypto"
import { getAddress } from "viem"

// The caller supplies the initialized official SDK and a challenge-proven
// address. Retain privateEvidence only in protected storage.
export async function lookupMeAssociation({ sdk, address, network, layer }) {
  const checkedAt = new Date().toISOString()
  let method = "getMeIdBySubAccount"
  try {
    const query = sdk.wallet
      .convert0xToMeAddress(getAddress(address))
      .toLowerCase()
    const result = await sdk.identity.getMeIdBySubAccount(query, layer)
    if (!result || typeof result.hasMeId !== "boolean") {
      return { status: "unavailable", checkedAt, method, network, layer }
    }
    if (!result.hasMeId) {
      method = "getMeIdByAddress"
      const primary = await sdk.identity.getMeIdByAddress(query, layer)
      if (!primary || typeof primary.hasMeId !== "boolean")
        return { status: "unavailable", checkedAt, method, network, layer }
      if (!primary.hasMeId)
        return { status: "missing", checkedAt, method, network, layer }
      if (!primary.info?.address)
        return { status: "incomplete", checkedAt, method, network, layer }
      if (primary.info.address.toLowerCase() !== query)
        return { status: "mismatch", checkedAt, method, network, layer }
      const privateEvidence = {
        salt: randomBytes(32).toString("hex"),
        query,
        info: primary.info,
        network,
        layer,
        checkedAt,
      }
      const evidenceDigest = createHash("sha256")
        .update(JSON.stringify(privateEvidence))
        .digest("hex")
      return {
        status: "associated",
        checkedAt,
        method,
        network,
        layer,
        evidenceDigest,
        privateEvidence,
      }
    }
    const info = result.info
    if (!info?.address)
      return { status: "incomplete", checkedAt, method, network, layer }

    let associated = info.subAccount
    let source = method
    let reciprocalInfo = null
    if (!associated) {
      const reciprocal = await sdk.identity.getMeIdByAddress(
        info.address,
        layer
      )
      if (
        !reciprocal.hasMeId ||
        !reciprocal.info?.address ||
        !reciprocal.info?.subAccount
      ) {
        return { status: "incomplete", checkedAt, method, network, layer }
      }
      if (
        reciprocal.info.address.toLowerCase() !== info.address.toLowerCase()
      ) {
        return { status: "mismatch", checkedAt, method, network, layer }
      }
      associated = reciprocal.info.subAccount
      reciprocalInfo = reciprocal.info
      source = "getMeIdBySubAccount+getMeIdByAddress"
    }
    if (associated.toLowerCase() !== query) {
      return { status: "mismatch", checkedAt, method: source, network, layer }
    }
    const privateEvidence = {
      salt: randomBytes(32).toString("hex"),
      query,
      info,
      reciprocalInfo,
      network,
      layer,
      checkedAt,
    }
    const evidenceDigest = createHash("sha256")
      .update(JSON.stringify(privateEvidence))
      .digest("hex")
    return {
      status: "associated",
      checkedAt,
      method: source,
      network,
      layer,
      evidenceDigest,
      privateEvidence,
    }
  } catch {
    return { status: "unavailable", checkedAt, method, network, layer }
  }
}
