-- A payment held for owner review is paid, if the owner approves, by a second
-- transaction (finalizeHeld). tx_hash stays the relayed request transaction;
-- this column records the transaction that settled the hold.
ALTER TABLE payment_operations ADD COLUMN settlement_tx_hash TEXT;