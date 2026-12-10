import { getAddress } from "viem"

export function assertActiveOwnerMandate({
  actualChainId,
  expectedChainId,
  owner,
  vault,
  signer,
  timestamp,
  mandate,
}) {
  if (
    actualChainId !== expectedChainId ||
    getAddress(mandate.owner) !== getAddress(owner) ||
    getAddress(mandate.vault) !== getAddress(vault) ||
    getAddress(mandate.signer) !== getAddress(signer) ||
    mandate.revoked ||
    BigInt(timestamp) >= BigInt(mandate.expiresAt)
  )
    throw new Error("Confirmed mandate is not active for this owner and chain")
}
