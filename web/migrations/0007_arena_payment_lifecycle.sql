-- Associates arena proposals with the shared, owner-scoped D1 payment
-- operation ledger. Arena rows are still distinguished by the arena owner,
-- deployment and dedicated signer/relayer service bindings.
ALTER TABLE guardian_arena_submissions
  ADD COLUMN payment_operation_id TEXT;

ALTER TABLE guardian_arena_submissions
  ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'simulation';

ALTER TABLE guardian_arena_submissions
  ADD COLUMN policy_observation TEXT;

CREATE INDEX IF NOT EXISTS guardian_arena_submissions_payment_operation
  ON guardian_arena_submissions(payment_operation_id);
