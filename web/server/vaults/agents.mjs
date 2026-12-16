import { getAddress } from "viem"

// Agents enrolled for a vault. Agent IDs are global in the passport registry,
// so every read and write here is keyed by (chain, vault, agent).

const AGENT_ID = /^[1-9][0-9]{0,77}$/

export function isAgentId(value) {
  return typeof value === "string" && AGENT_ID.test(value)
}

export async function selectedAgent(db, chainId, vault) {
  const row = await db
    .prepare(
      "SELECT agent_id, signer_address FROM vault_agents WHERE chain_id = ? AND vault_address = ? AND selected = 1"
    )
    .bind(chainId, vault.toLowerCase())
    .first()
  return row
    ? { agentId: row.agent_id, signer: getAddress(row.signer_address) }
    : null
}

export async function agentsOfVault(db, chainId, vault) {
  const { results } = await db
    .prepare(
      "SELECT agent_id, signer_address, enrolled_block, selected FROM vault_agents " +
        "WHERE chain_id = ? AND vault_address = ? ORDER BY CAST(agent_id AS INTEGER)"
    )
    .bind(chainId, vault.toLowerCase())
    .all()
  return results.map((row) => ({
    agentId: row.agent_id,
    signer: getAddress(row.signer_address),
    enrolledBlock: Number(row.enrolled_block),
    selected: row.selected === 1,
  }))
}

// Makes `agentId` the vault's one selected agent. The two statements run as one
// atomic batch, and the partial unique index allows only one selected row.
export async function selectAgent(
  db,
  chainId,
  vault,
  { agentId, signer, enrolledBlock, label = null }
) {
  if (!isAgentId(agentId)) throw new Error("Invalid agent ID")
  // A short display name chosen by the owner; never shown publicly.
  const name =
    typeof label === "string"
      ? label
          .replace(/[^\p{L}\p{N} ._-]/gu, "")
          .trim()
          .slice(0, 40) || null
      : null
  const key = vault.toLowerCase()
  await db.batch([
    db
      .prepare(
        "UPDATE vault_agents SET selected = 0 WHERE chain_id = ? AND vault_address = ?"
      )
      .bind(chainId, key),
    db
      .prepare(
        "INSERT INTO vault_agents (chain_id, vault_address, agent_id, signer_address, enrolled_block, selected, label) " +
          "VALUES (?, ?, ?, ?, ?, 1, ?) ON CONFLICT(chain_id, vault_address, agent_id) DO UPDATE SET " +
          "signer_address = excluded.signer_address, enrolled_block = excluded.enrolled_block, selected = 1, " +
          "label = COALESCE(excluded.label, vault_agents.label)"
      )
      .bind(chainId, key, agentId, signer.toLowerCase(), enrolledBlock, name),
  ])
}

// The agent a vault pays through. A legacy vault may still fall back to the
// owner-wide setting from before per-vault selection; factory vaults never do.
export async function agentForVault(
  db,
  { chainId, vault, source, legacyAgentId }
) {
  const selected = await selectedAgent(db, chainId, vault)
  if (selected) return selected.agentId
  return source === "legacy" && isAgentId(legacyAgentId) ? legacyAgentId : null
}
