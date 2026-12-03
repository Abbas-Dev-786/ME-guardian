import { hashTypedData, keccak256, stringToHex } from "viem"

export const ME_ID_PRESENT = keccak256(stringToHex("ME_ID_PRESENT"))

export const claimTypes = {
  Claim: [
    { name: "owner", type: "address" },
    { name: "claimType", type: "bytes32" },
    { name: "issuerId", type: "bytes32" },
    { name: "epoch", type: "uint64" },
    { name: "checkedAt", type: "uint64" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "nonce", type: "uint256" },
    { name: "evidenceDigest", type: "bytes32" },
  ],
}

export const paymentIntentTypes = {
  PaymentIntent: [
    { name: "agentId", type: "uint256" },
    { name: "agentSigner", type: "address" },
    { name: "asset", type: "address" },
    { name: "payeeId", type: "bytes32" },
    { name: "payeeVersion", type: "uint64" },
    { name: "proposedRecipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "policyVersion", type: "uint64" },
    { name: "purposeHash", type: "bytes32" },
  ],
}

export function claimDigest(chainId, registry, claim) {
  return hashTypedData({
    domain: {
      name: "GuardianIdentityAttestation",
      version: "1",
      chainId,
      verifyingContract: registry,
    },
    types: claimTypes,
    primaryType: "Claim",
    message: claim,
  })
}

export function paymentIntentDigest(chainId, vault, intent) {
  return hashTypedData({
    domain: {
      name: "GuardianVault",
      version: "1",
      chainId,
      verifyingContract: vault,
    },
    types: paymentIntentTypes,
    primaryType: "PaymentIntent",
    message: intent,
  })
}
