-- Phase 5: scoped credentials for external agents. The owner issues one for an
-- enrolled agent of one vault. Only the SHA-256 of the token is stored; the
-- token is shown to the owner once. A credential works only while its agent is
-- the vault's selected and only active mandate, so revoking or replacing the
-- mandate on chain also stops the credential.
CREATE TABLE IF NOT EXISTS agent_credentials (
  credential_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  signer_address TEXT NOT NULL,
  scopes TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  replaced_by TEXT,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS agent_credentials_vault
  ON agent_credentials (chain_id, vault_address, revoked_at, expires_at);

-- Proposal jobs an agent created, so an agent can read only its own jobs and
-- never the owner's.
CREATE TABLE IF NOT EXISTS agent_proposals (
  job_id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_proposals_agent
  ON agent_proposals (chain_id, vault_address, agent_id, created_at);
