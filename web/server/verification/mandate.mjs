import { getAddress, zeroAddress, zeroHash } from "viem"
import { ME_ID_PRESENT } from "../../shared/typed-data.mjs"
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }

export async function readMandate(
  client,
  deployment,
  agentId,
  observation,
  blockNumber
) {
  if (typeof agentId !== "bigint" || agentId <= 0n)
    throw new Error("Invalid mandate ID")
  if ((await client.getChainId()) !== deployment.chainId)
    throw new Error("Unexpected chain")
  const identity = getAddress(deployment.identityRegistry)
  const passport = getAddress(deployment.passportRegistry)
  const vault = getAddress(deployment.vault)
  const block = await client.getBlock(
    blockNumber === undefined ? { blockTag: "latest" } : { blockNumber }
  )
  if (block.number === null || !block.hash) throw new Error("Block unavailable")
  const call = (address, abi, functionName, args = []) =>
    client.readContract({
      address,
      abi,
      functionName,
      args,
      blockNumber: block.number,
    })
  const [mandate, vaultOwner, vaultPassport, identityAddress, frozen] =
    await Promise.all([
      call(passport, passportAbi, "getMandate", [agentId]),
      call(vault, vaultAbi, "owner"),
      call(vault, vaultAbi, "passportRegistry"),
      call(passport, passportAbi, "identityRegistry"),
      call(vault, vaultAbi, "frozen"),
    ])
  if (
    !mandate ||
    mandate.owner === zeroAddress ||
    getAddress(mandate.vault) !== vault ||
    getAddress(mandate.owner) !== getAddress(vaultOwner) ||
    getAddress(vaultPassport) !== passport ||
    getAddress(identityAddress) !== identity
  )
    throw new Error("Mandate or deployment binding is invalid")
  const [claim, issuer, quarantined, revokedClaim] = await Promise.all([
    call(identity, identityAbi, "getClaim", [mandate.claimHash]),
    call(identity, identityAbi, "issuers", [mandate.issuerId]),
    call(identity, identityAbi, "isEpochQuarantined", [
      mandate.issuerId,
      mandate.epoch,
    ]),
    call(identity, identityAbi, "revokedClaims", [
      mandate.issuerId,
      mandate.epoch,
      mandate.claimHash,
    ]),
  ])
  if (
    !claim ||
    getAddress(claim.owner) !== getAddress(mandate.owner) ||
    claim.claimType !== ME_ID_PRESENT ||
    claim.issuerId !== mandate.issuerId ||
    BigInt(claim.epoch) !== BigInt(mandate.epoch) ||
    BigInt(claim.checkedAt) > BigInt(claim.issuedAt) ||
    BigInt(claim.issuedAt) >= BigInt(claim.expiresAt) ||
    BigInt(claim.expiresAt) - BigInt(claim.checkedAt) > 3600n ||
    (await call(identity, identityAbi, "hashClaim", [claim])) !==
      mandate.claimHash
  )
    throw new Error("Identity claim binding is invalid")
  const latestBlock = await client.getBlock({ blockNumber: block.number })
  if (latestBlock.hash !== block.hash) throw new Error("Block was reorganized")
  const associated =
    observation?.status === "associated" &&
    observation.address?.toLowerCase() === mandate.owner.toLowerCase() &&
    observation.evidenceDigest === claim.evidenceDigest &&
    claim.evidenceDigest !== zeroHash &&
    claim.claimType === ME_ID_PRESENT &&
    claim.owner.toLowerCase() === mandate.owner.toLowerCase() &&
    Math.floor(Date.parse(observation.checkedAt) / 1000) ===
      Number(claim.checkedAt)
  const expired = BigInt(block.timestamp) >= BigInt(mandate.expiresAt)
  const authorization = mandate.revoked
    ? "Revoked"
    : frozen
      ? "Frozen"
      : quarantined
        ? "Quarantined"
        : expired
          ? "Expired"
          : "Active"
  return {
    chainId: deployment.chainId,
    vault,
    agentId: agentId.toString(),
    owner: mandate.owner,
    agentSigner: mandate.signer,
    authorization,
    mandateExpiresAt: mandate.expiresAt.toString(),
    observation: associated
      ? {
          label: "ME ID association checked by Guardian (trusted attester)",
          checkedAt: observation.checkedAt,
          assurance: "ME_ID_PRESENT — Guardian-observed account association",
        }
      : null,
    enrollment: {
      issuerId: mandate.issuerId,
      epoch: mandate.epoch.toString(),
      currentIssuerEpoch: issuer[1].toString(),
      checkedAt: claim.checkedAt.toString(),
      issuedAt: claim.issuedAt.toString(),
      expiresAt: claim.expiresAt.toString(),
      expired: BigInt(block.timestamp) >= BigInt(claim.expiresAt),
      revoked: revokedClaim,
      quarantined,
      claimHash: mandate.claimHash,
    },
    source: {
      blockNumber: block.number.toString(),
      blockHash: block.hash,
      blockTimestamp: block.timestamp.toString(),
      observedAt: new Date().toISOString(),
    },
  }
}
