-- Where the monitor's mandate check resumes. Each run reads a bounded batch of
-- vault_agents after `after_key` (a vault address) and stores the last vault
-- it covered; an empty key means the next run starts from the first vault.
-- chain_cursors holds integer block numbers, so text keys get their own table.
CREATE TABLE IF NOT EXISTS monitor_cursors (
  name TEXT PRIMARY KEY,
  after_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- The order the monitor reads agents in, so each batch is an index range scan.
CREATE INDEX IF NOT EXISTS vault_agents_monitor_order
  ON vault_agents(vault_address, chain_id, agent_id);
