-- Platform-wide stop switch for payments. While paused, Guardian prepares no
-- payment, accepts no agent signature and relays nothing. Owner wallets can
-- still freeze, revoke and recover on chain. Set by an operator with Wrangler.
CREATE TABLE IF NOT EXISTS platform_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  payments_paused INTEGER NOT NULL DEFAULT 0 CHECK (payments_paused IN (0, 1)),
  reason TEXT,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO platform_control (singleton, payments_paused, reason, updated_at)
  VALUES (1, 0, NULL, 0);

-- A name the owner gives each agent, shown in the owner workspace only.
ALTER TABLE vault_agents ADD COLUMN label TEXT;
