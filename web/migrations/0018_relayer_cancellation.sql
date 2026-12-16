-- The signed cancellation for a stuck relayed payment, kept so it can be
-- broadcast again if the first broadcast was lost. Public transaction data only.
ALTER TABLE payment_operations ADD COLUMN cancel_raw_tx TEXT;
