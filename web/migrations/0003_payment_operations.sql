-- Payment state is durable across Worker restarts and shared by the private
-- signer, relayer and owner application. Never store private keys here.
CREATE TABLE IF NOT EXISTS payment_operations (
  operation_id TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  tx_hash TEXT,
  request_hash TEXT,
  prepared_block INTEGER,
  prepared_block_hash TEXT,
  intent_json TEXT,
  signature TEXT,
  decision TEXT,
  reason_code INTEGER,
  movement_source TEXT,
  payload_json TEXT,
  processing_token TEXT,
  relayer_address TEXT,
  relayer_nonce TEXT,
  broadcast_after_block INTEGER,
  signed_raw_tx TEXT,
  replacement_hash TEXT,
  submission_started_at INTEGER,
  dropped_at INTEGER,
  status_detail TEXT,
  reconcile_cursor_block INTEGER,
  PRIMARY KEY (operation_id, owner_address)
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_operation_relayer_nonce
  ON payment_operations(relayer_address, relayer_nonce)
  WHERE relayer_address IS NOT NULL AND relayer_nonce IS NOT NULL;
CREATE TABLE IF NOT EXISTS payment_relayer_state (
  relayer_address TEXT PRIMARY KEY,
  next_nonce TEXT NOT NULL,
  reserved_owner TEXT,
  reserved_operation TEXT,
  reserved_nonce TEXT,
  lease_token TEXT,
  lease_expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS payment_operation_transactions (
  operation_id TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  relayer_address TEXT NOT NULL,
  relayer_nonce TEXT NOT NULL,
  to_address TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  transaction_kind TEXT NOT NULL,
  replacement_of TEXT,
  block_number INTEGER,
  block_hash TEXT,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (owner_address, operation_id, tx_hash)
);
CREATE INDEX IF NOT EXISTS payment_operation_transactions_hash
  ON payment_operation_transactions(tx_hash);
