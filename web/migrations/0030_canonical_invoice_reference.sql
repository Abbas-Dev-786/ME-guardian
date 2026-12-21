-- Fold punctuation and spacing differences out of invoice references while
-- retaining invoice_key for operations created by earlier releases.
ALTER TABLE payment_operations ADD COLUMN canonical_invoice_key TEXT;
CREATE INDEX IF NOT EXISTS payment_operations_canonical_invoice_key
  ON payment_operations(canonical_invoice_key)
  WHERE canonical_invoice_key IS NOT NULL;
