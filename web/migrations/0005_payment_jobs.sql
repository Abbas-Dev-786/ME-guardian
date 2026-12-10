-- Owner-scoped model proposal jobs for the private jobs Worker. Matches the
-- local job store schema. Stores sanitized model results, never invoice text,
-- API keys or signatures.
CREATE TABLE IF NOT EXISTS payment_jobs (
  job_id TEXT PRIMARY KEY,
  owner_address TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  proposal_json TEXT,
  payment_operation_id TEXT,
  error_code TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner_address, chain_id, vault_address, operation_id)
);
