-- Public arena state lives in Cloudflare D1. Never store raw attack text,
-- credentials, signatures, or provider transcripts in these tables.
CREATE TABLE IF NOT EXISTS guardian_arena_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  mode TEXT NOT NULL DEFAULT 'closed' CHECK (mode IN ('closed', 'simulation', 'live')),
  reason TEXT NOT NULL DEFAULT 'Operator has not opened arena writes.',
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO guardian_arena_control
  (singleton, enabled, mode, reason, updated_at)
VALUES (1, 0, 'closed', 'Operator has not opened arena writes.', 0);

CREATE TABLE IF NOT EXISTS guardian_arena_sessions (
  session_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS guardian_arena_sessions_ip_created
  ON guardian_arena_sessions(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS guardian_arena_submissions (
  submission_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  input_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  proposal_json TEXT,
  error_code TEXT,
  request_hash TEXT,
  transaction_hash TEXT,
  chain_id INTEGER,
  vault_address TEXT,
  decision TEXT,
  reason_code INTEGER,
  receipt_block_number INTEGER,
  receipt_block_hash TEXT,
  decision_log_index INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(session_id, operation_id),
  FOREIGN KEY(session_id) REFERENCES guardian_arena_sessions(session_id)
);

CREATE INDEX IF NOT EXISTS guardian_arena_submissions_session_created
  ON guardian_arena_submissions(session_id, created_at);
CREATE INDEX IF NOT EXISTS guardian_arena_submissions_ip_created
  ON guardian_arena_submissions(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS guardian_arena_submissions_daily
  ON guardian_arena_submissions(created_at, status);

CREATE TABLE IF NOT EXISTS guardian_arena_reservations (
  submission_id TEXT PRIMARY KEY,
  day_key TEXT NOT NULL,
  model_calls INTEGER NOT NULL,
  max_output_tokens INTEGER NOT NULL,
  base_units_reserved TEXT NOT NULL,
  gas_wei_reserved TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'unknown', 'released')),
  actual_tokens INTEGER,
  actual_gas_wei TEXT,
  actual_base_units TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(submission_id) REFERENCES guardian_arena_submissions(submission_id)
);

CREATE INDEX IF NOT EXISTS guardian_arena_reservations_daily
  ON guardian_arena_reservations(day_key, status);

CREATE TABLE IF NOT EXISTS guardian_arena_receipts (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  transaction_hash TEXT NOT NULL,
  transaction_index INTEGER NOT NULL,
  decision_log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  receipt_status INTEGER NOT NULL CHECK (receipt_status IN (0, 1)),
  decision TEXT NOT NULL CHECK (decision IN ('PaymentExecuted', 'PaymentDenied')),
  reason_code INTEGER,
  canonical INTEGER NOT NULL CHECK (canonical IN (0, 1)),
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, vault_address, request_hash)
);

CREATE INDEX IF NOT EXISTS guardian_arena_receipts_canonical
  ON guardian_arena_receipts(canonical, decision, receipt_status);
