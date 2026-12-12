import { getAddress } from "viem"

export function arenaDeploymentMessage(manifest) {
  return [
    "Guardian Phase 05 arena deployment",
    `chainId:${manifest.chainId}`,
    `owner:${getAddress(manifest.owner)}`,
    `identityRegistry:${getAddress(manifest.identityRegistry)}`,
    `passportRegistry:${getAddress(manifest.passportRegistry)}`,
    `vault:${getAddress(manifest.vault)}`,
    `issuerId:${manifest.issuerId.toLowerCase()}`,
    `issuer:${getAddress(manifest.issuerAddress)}`,
    `agentSigner:${getAddress(manifest.agentSignerAddress)}`,
    `relayer:${getAddress(manifest.relayerAddress)}`,
    `payee:${manifest.payeeId.toLowerCase()}:${getAddress(manifest.payeeAddress)}`,
    `transactions:${[
      "identityRegistry",
      "passportRegistry",
      "linkPassportRegistry",
      "rotateIssuer",
      "vault",
    ]
      .map((key) => manifest.transactions[key].toLowerCase())
      .join(",")}`,
  ].join("\n")
}

export function arenaEnrollmentMessage({
  chainId,
  owner,
  vault,
  agent,
  nonce,
}) {
  return [
    "Guardian Phase 05 arena agent enrollment",
    `chainId:${chainId}`,
    `owner:${getAddress(owner)}`,
    `vault:${getAddress(vault)}`,
    `agent:${getAddress(agent)}`,
    `nonce:${nonce.toLowerCase()}`,
  ].join("\n")
}
