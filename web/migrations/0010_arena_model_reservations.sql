-- Keep provider-call concurrency independent from payment and gas reservations.
ALTER TABLE guardian_arena_reservations
  ADD COLUMN model_status TEXT NOT NULL DEFAULT 'settled'
  CHECK (model_status IN ('reserved', 'unknown', 'settled'));

ALTER TABLE guardian_arena_reservations
  ADD COLUMN usage_evidence_ref TEXT;

-- Any legacy unsettled reservation may represent a provider call with unknown
-- outcome, so it continues to occupy a concurrency slot until operator review.
UPDATE guardian_arena_reservations
SET model_status = CASE
  WHEN status IN ('reserved', 'unknown') THEN 'unknown'
  ELSE 'settled'
END;

CREATE INDEX IF NOT EXISTS guardian_arena_reservations_model_status
  ON guardian_arena_reservations(model_status, updated_at);
