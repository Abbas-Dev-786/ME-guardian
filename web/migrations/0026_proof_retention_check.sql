-- Supplier-proof retention records when it last examined a proof, so proofs
-- whose payee version is still active (or whose chain read failed) move to
-- the back of the queue instead of blocking the next batch.
ALTER TABLE vendor_registration_proofs ADD COLUMN retention_checked_at INTEGER;

CREATE INDEX IF NOT EXISTS vendor_proofs_retention_queue
  ON vendor_registration_proofs(COALESCE(retention_checked_at, 0), verified_at)
  WHERE vendor_signature <> '0x';
