-- Owner transactions prepared by the local gate scripts and reviewed in the
-- browser. Rows hold unsigned public transaction fields only. The route that
-- reads them is local-only, so this table stays empty in hosted deployments.
CREATE TABLE IF NOT EXISTS gate_transactions (
  id TEXT PRIMARY KEY,
  chain INTEGER NOT NULL,
  owner TEXT NOT NULL,
  label TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready',
  hash TEXT,
  UNIQUE(chain, owner, label)
);
