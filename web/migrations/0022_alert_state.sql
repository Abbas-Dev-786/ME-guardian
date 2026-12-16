-- Alert state for the monitor Worker, so an alert is sent when a problem
-- starts, repeated while it lasts, and resolved once when it clears.
CREATE TABLE IF NOT EXISTS alert_state (
  alert_id TEXT PRIMARY KEY,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  severity TEXT NOT NULL,
  detail TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_sent INTEGER NOT NULL
);
