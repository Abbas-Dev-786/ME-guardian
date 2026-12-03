import { getAddress } from "viem"

export function deploymentFromEnvironment(value, expectedChainId) {
  const manifest = JSON.parse(value)
  if (manifest.chainId !== expectedChainId)
    throw new Error("Unexpected deployment chain")
  return {
    chainId: manifest.chainId,
    identityRegistry: getAddress(manifest.identityRegistry),
    passportRegistry: getAddress(manifest.passportRegistry),
    vault: getAddress(manifest.vault),
  }
}
