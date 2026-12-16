-- Per-wallet rate limits and per-vault gas accounting.
CREATE TABLE IF NOT EXISTS identity_lookup_budget (
  wallet_address TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  PRIMARY KEY (wallet_address, window_start)
);
CREATE TABLE IF NOT EXISTS tenant_gas_ledger (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  day_key TEXT NOT NULL,
  reserved_wei TEXT NOT NULL,
  spent_wei TEXT NOT NULL,
  PRIMARY KEY (chain_id, vault_address, day_key)
);
