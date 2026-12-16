-- Settlement of a relayer gas reservation. When an operation's transaction is
-- final, its reservation is replaced by the gas it actually cost.
ALTER TABLE payment_operations ADD COLUMN gas_reserved_day TEXT;
ALTER TABLE payment_operations ADD COLUMN gas_spent_wei TEXT;
