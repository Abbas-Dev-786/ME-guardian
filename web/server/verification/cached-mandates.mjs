import { getAddress } from "viem"
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { mandateAuthorization } from "../vaults/mandates.mjs"

// A backup must not advance the shared index or delete rows when it is behind
// another node. Recheck cached agent IDs on chain and mark the list incomplete.
export async function readCachedMandates({
  client,
  db,
  deployment,
  blockNumber,
  expectedBlockHash,
  max = 50,
}) {
  const { chainId, vault, passportRegistry, identityRegistry } = deployment
  const { results } = await db
    .prepare(
      "SELECT agent_id, enrolled_block, selected FROM vault_agents WHERE chain_id = ? AND vault_address = ? ORDER BY CAST(agent_id AS INTEGER) DESC LIMIT ?"
    )
    .bind(chainId, vault.toLowerCase(), max + 1)
    .all()
  const block = await client.getBlock({ blockNumber })
  if (
    block.number === null ||
    !block.hash ||
    block.hash.toLowerCase() !== expectedBlockHash.toLowerCase()
  )
    throw new Error("Block unavailable")
  const read = (address, abi, functionName, args = []) =>
    client.readContract({
      address,
      abi,
      functionName,
      args,
      blockNumber: block.number,
    })
  const [owner, frozen] = await Promise.all([
    read(vault, vaultAbi, "owner"),
    read(vault, vaultAbi, "frozen"),
  ])
  const mandates = []
  for (const row of results.slice(0, max)) {
    if (BigInt(row.enrolled_block) > block.number) continue
    const mandate = await read(passportRegistry, passportAbi, "getMandate", [
      BigInt(row.agent_id),
    ])
    if (getAddress(mandate.vault) !== getAddress(vault)) continue
    const quarantined = await read(
      identityRegistry,
      identityAbi,
      "isEpochQuarantined",
      [mandate.issuerId, mandate.epoch]
    )
    const expired = BigInt(block.timestamp) >= BigInt(mandate.expiresAt)
    const ownerMatches = getAddress(mandate.owner) === getAddress(owner)
    const authorization = mandateAuthorization({
      revoked: mandate.revoked,
      frozen,
      quarantined,
      expired,
      ownerMatches,
    })
    mandates.push({
      agentId: row.agent_id,
      signer: getAddress(mandate.signer),
      owner: getAddress(mandate.owner),
      expiresAt: mandate.expiresAt.toString(),
      enrolledBlock: Number(row.enrolled_block),
      selected: row.selected === 1,
      revoked: mandate.revoked,
      expired,
      active: !mandate.revoked && !expired && ownerMatches,
      quarantined,
      authorization,
      canPayNow: authorization === "Active",
    })
  }
  const canonical = await client.getBlock({ blockNumber: block.number })
  if (canonical.hash !== block.hash) throw new Error("Block was reorganized")
  mandates.sort((a, b) =>
    BigInt(a.agentId) < BigInt(b.agentId)
      ? -1
      : BigInt(a.agentId) > BigInt(b.agentId)
        ? 1
        : 0
  )
  return {
    mandates,
    block,
    frozen,
    complete: false,
    truncated: results.length > max,
  }
}
