-- Bounded retries for model jobs. attempts counts provider claims per job;
-- retry_at is the earliest time (ms) a rate-limited job may be claimed again.
-- Additive only, so the previous Worker keeps working before it is replaced.
ALTER TABLE payment_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payment_jobs ADD COLUMN retry_at INTEGER;
