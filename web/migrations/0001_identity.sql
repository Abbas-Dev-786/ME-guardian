CREATE TABLE owner_challenges (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  message TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE TABLE owner_sessions (
  token_hash TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  challenge_id TEXT NOT NULL,
  verified_at INTEGER NOT NULL
);

CREATE TABLE identity_requests (requested_at INTEGER NOT NULL);
CREATE INDEX identity_requests_requested_at ON identity_requests(requested_at);

CREATE TABLE identity_observations (
  address TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  evidence_digest TEXT NOT NULL,
  private_evidence TEXT NOT NULL
);
