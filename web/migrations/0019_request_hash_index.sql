-- Agent signature lookups find a waiting operation by its exact request hash.
CREATE INDEX IF NOT EXISTS payment_operations_waiting_request
  ON payment_operations(request_hash) WHERE status = 'signing-requested';
