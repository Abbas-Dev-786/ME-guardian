CREATE TABLE IF NOT EXISTS guardian_arena_deployment (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  chain_id INTEGER NOT NULL CHECK (chain_id=400),
  owner_address TEXT NOT NULL,
  identity_registry TEXT NOT NULL,
  passport_registry TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  issuer_id TEXT NOT NULL,
  issuer_address TEXT NOT NULL,
  deployment_json TEXT NOT NULL,
  owner_signature TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
