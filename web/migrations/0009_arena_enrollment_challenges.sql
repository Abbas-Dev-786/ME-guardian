CREATE TABLE IF NOT EXISTS guardian_arena_enrollment_challenges (
  nonce TEXT PRIMARY KEY,
  owner_address TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS guardian_arena_enrollment_challenges_expiry
  ON guardian_arena_enrollment_challenges(expires_at);
