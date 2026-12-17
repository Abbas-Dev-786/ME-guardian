-- Indexes for lookups on public and sign-in paths, so their cost stays flat as
-- tables grow, and for budget-window cleanup.
CREATE INDEX IF NOT EXISTS identity_observations_address
  ON identity_observations(lower(address), checked_at);
CREATE INDEX IF NOT EXISTS payment_operations_tx_hash
  ON payment_operations(lower(tx_hash));
CREATE INDEX IF NOT EXISTS payment_operations_replacement_hash
  ON payment_operations(lower(replacement_hash));
CREATE INDEX IF NOT EXISTS payment_operation_transactions_lower_hash
  ON payment_operation_transactions(lower(tx_hash));
CREATE INDEX IF NOT EXISTS identity_lookup_budget_window
  ON identity_lookup_budget(window_start);
