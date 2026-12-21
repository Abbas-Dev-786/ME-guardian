-- Browser pairing for the local Guardian MCP (plan/MCP-LOGIN.md, phase 3).
-- One row per login attempt. A local MCP process starts an attempt with its
-- public signer address, the owner approves or denies it in the browser, and
-- the process then exchanges its private device code (after proving it holds
-- the signer key) for one scoped agent credential.
--
-- The device code and the human code are stored only as SHA-256 digests. The
-- bearer credential itself is never stored here: `credential_id` points at the
-- agent_credentials row that holds its hash.
--
-- Status: pending -> approved -> consumed, or pending/approved -> denied or
-- cancelled (a newer start for the same signer). An attempt past `expires_at`
-- is treated as expired whatever its status says.
CREATE TABLE IF NOT EXISTS mcp_pairing_attempts (
  attempt_id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL,
  human_code_hash TEXT NOT NULL,
  signer_address TEXT NOT NULL,
  device_label TEXT NOT NULL,
  scopes TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'cancelled')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- Polling budget: the smallest gap between polls, the last poll and a count.
  interval_seconds INTEGER NOT NULL DEFAULT 5,
  last_polled_at INTEGER,
  poll_count INTEGER NOT NULL DEFAULT 0,
  -- The owner's decision.
  vault_address TEXT,
  owner_address TEXT,
  agent_id TEXT,
  approved_scopes TEXT,
  approved_days INTEGER CHECK (approved_days IS NULL OR approved_days BETWEEN 1 AND 30),
  decided_at INTEGER,
  -- Proof of possession of the signer key: a single-use challenge.
  challenge_hash TEXT,
  challenge_message TEXT,
  challenge_expires_at INTEGER,
  challenge_used_at INTEGER,
  -- The one credential this attempt minted.
  credential_id TEXT,
  consumed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_pairing_device_code
  ON mcp_pairing_attempts (device_code_hash);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_pairing_human_code
  ON mcp_pairing_attempts (human_code_hash);

-- A new start for a signer finds that signer's open attempts and unused
-- pairing credentials.
CREATE INDEX IF NOT EXISTS mcp_pairing_signer
  ON mcp_pairing_attempts (chain_id, signer_address, status);

-- Retention and the live-attempt cap read by expiry.
CREATE INDEX IF NOT EXISTS mcp_pairing_expiry
  ON mcp_pairing_attempts (expires_at);
