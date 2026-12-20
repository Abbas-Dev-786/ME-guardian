-- Mandates that can never be active again. In AgentPassportRegistry,
-- revocation is permanent and expiresAt is fixed at enrollment, so a mandate
-- seen revoked or expired at a block at least `confirmations` deep stays that
-- way. Such a row is marked final and is no longer read from the chain; it is
-- shown from the cached mandate owner and expiry instead. A final row is not
-- counted toward the bounded read, so revoking extra mandates lifts the
-- "too many mandates" block.
--
-- final_block is the confirmed block the final state was read at.
-- mandate_expires_at is a uint64 and is stored as decimal text.
ALTER TABLE vault_agents ADD COLUMN final_state TEXT
  CHECK (final_state IS NULL OR final_state IN ('revoked', 'expired'));
ALTER TABLE vault_agents ADD COLUMN final_block INTEGER;
ALTER TABLE vault_agents ADD COLUMN mandate_owner TEXT;
ALTER TABLE vault_agents ADD COLUMN mandate_expires_at TEXT;

-- The mandates still read from the chain on every check.
CREATE INDEX IF NOT EXISTS vault_agents_open
  ON vault_agents(chain_id, vault_address) WHERE final_state IS NULL;
