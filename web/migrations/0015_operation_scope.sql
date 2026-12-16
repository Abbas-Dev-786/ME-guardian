-- Tenant scope for payment operations. The columns are nullable so the
-- migration is additive; new code writes all three and refuses rows without them.
ALTER TABLE payment_operations ADD COLUMN chain_id INTEGER;
ALTER TABLE payment_operations ADD COLUMN vault_address TEXT;
ALTER TABLE payment_operations ADD COLUMN agent_id TEXT;
-- Max gas cost (wei, decimal string) reserved for this operation in tenant_gas_ledger.
ALTER TABLE payment_operations ADD COLUMN gas_reserved_wei TEXT;
CREATE INDEX IF NOT EXISTS payment_operations_vault
  ON payment_operations(chain_id, vault_address, created_at);
