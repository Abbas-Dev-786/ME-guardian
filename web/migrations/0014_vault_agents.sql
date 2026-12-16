-- Agents enrolled for a vault. Replaces the owner-wide active_agent_id setting.
-- Agent IDs are global in the passport registry, so the vault is part of the key.
CREATE TABLE IF NOT EXISTS vault_agents (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  signer_address TEXT NOT NULL,
  enrolled_block INTEGER NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0, 1)),
  PRIMARY KEY (chain_id, vault_address, agent_id)
);
-- At most one selected agent per vault, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS vault_agents_one_selected
  ON vault_agents(chain_id, vault_address) WHERE selected = 1;
