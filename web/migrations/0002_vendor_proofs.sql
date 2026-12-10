CREATE TABLE vendor_proof_challenges (
  challenge_id TEXT PRIMARY KEY,
  owner_address TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  payee_id TEXT NOT NULL,
  vendor_key TEXT NOT NULL,
  payout_address TEXT NOT NULL,
  nonce TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('issued', 'verified')),
  created_at INTEGER NOT NULL,
  chain_id INTEGER NOT NULL,
  payee_version TEXT NOT NULL
);

CREATE TABLE vendor_registration_proofs (
  proof_digest TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL UNIQUE,
  owner_address TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  payee_id TEXT NOT NULL,
  vendor_key TEXT NOT NULL,
  payout_address TEXT NOT NULL,
  vendor_signature TEXT NOT NULL,
  payout_signature TEXT,
  verified_at INTEGER NOT NULL,
  FOREIGN KEY (challenge_id) REFERENCES vendor_proof_challenges(challenge_id)
);

CREATE INDEX vendor_challenges_owner ON vendor_proof_challenges(owner_address, created_at);
