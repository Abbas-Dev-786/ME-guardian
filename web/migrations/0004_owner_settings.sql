CREATE TABLE IF NOT EXISTS guardian_owner_settings (
  owner_address TEXT NOT NULL,
  setting_key TEXT NOT NULL,
  setting_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_address, setting_key)
);
