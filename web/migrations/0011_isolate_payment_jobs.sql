-- DESTRUCTIVE: drops payment_jobs. Do not apply to any environment until its
-- rows have been copied to the guardian-jobs database and the counts match.
-- Back up guardian-identity first; the backup is the rollback path.
--
-- Jobs were copied to the isolated guardian-jobs database. Remove the legacy
-- table from guardian-identity so private model workers cannot access it.
DROP TABLE IF EXISTS payment_jobs;
