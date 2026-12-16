-- Vaults discovered from factory events, plus the legacy vault entry.
-- Rows are inserted only after the indexer has re-checked them on chain.
CREATE TABLE IF NOT EXISTS tenant_vaults (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  asset_address TEXT NOT NULL,
  registry_set TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('factory', 'legacy')),
  created_block INTEGER NOT NULL,
  created_block_hash TEXT NOT NULL,
  created_tx TEXT NOT NULL,
  discovered_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, vault_address)
);
CREATE INDEX IF NOT EXISTS tenant_vaults_owner ON tenant_vaults(owner_address);

-- Log indexer progress, one row per stream, for example 'factory:<address>'.
CREATE TABLE IF NOT EXISTS chain_cursors (
  stream TEXT PRIMARY KEY,
  next_block INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
