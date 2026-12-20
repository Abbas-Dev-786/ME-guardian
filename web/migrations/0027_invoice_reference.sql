-- Invoice-level duplicate protection. invoice_key is the sha256 hex of
-- "<chainId>|<vault>|<payeeId>|<normalized invoice reference>" (see
-- invoiceKey in web/server/payments/cloudflare-owner-route.mjs). Rows without
-- a reference (owner payments without one, arena payments, older rows) keep
-- NULL and are never matched.
--
-- The index is not unique: whether an operation still holds its invoice
-- depends on its status, and statuses change after the insert (for example a
-- relayed payment found executed on chain). The insert statement itself
-- refuses a second live operation for the same key (INSERT ... WHERE NOT
-- EXISTS), which D1 runs atomically.
ALTER TABLE payment_operations ADD COLUMN invoice_key TEXT;
CREATE INDEX IF NOT EXISTS payment_operations_invoice_key
  ON payment_operations(invoice_key) WHERE invoice_key IS NOT NULL;
