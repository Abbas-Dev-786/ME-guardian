-- Optional ME Pass account check (plan/ME-pass.md, phase B). One row per
-- browser attempt. The browser's attempt cookie and the provider's auth code
-- are stored only as SHA-256 digests. The provider's access token, names,
-- phone, email and ME ID are never stored; the only provider datum kept is the
-- validated lowercase EVM address, and only after authorization.
--
-- State: pending -> processing -> authorized | failed (or back to pending after
-- a transient provider failure), pending -> cancelled, and any state -> closed
-- (superseded by a newer attempt of the same browser, or disconnected). An
-- attempt past `expires_at` is treated as expired whatever its state says.
-- A callback creates nothing but this row's outcome: no session, pairing
-- decision, credential or transaction.
CREATE TABLE IF NOT EXISTS me_pass_attempts (
  attempt_id TEXT PRIMARY KEY,
  browser_token_hash TEXT NOT NULL,
  auth_code_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'processing', 'authorized', 'cancelled', 'failed', 'closed')),
  address TEXT CHECK (address IS NULL OR (length(address) = 42 AND address = lower(address))),
  resume_path TEXT NOT NULL CHECK (resume_path IN ('/owner', '/connect/mcp')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- Atomic claim for the one callback that fetches the user information.
  claim_id TEXT,
  claimed_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS me_pass_auth_code
  ON me_pass_attempts (auth_code_hash);

CREATE INDEX IF NOT EXISTS me_pass_browser
  ON me_pass_attempts (browser_token_hash);

CREATE INDEX IF NOT EXISTS me_pass_expiry
  ON me_pass_attempts (expires_at);
