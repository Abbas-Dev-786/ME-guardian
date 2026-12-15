-- Local-only operator database. It holds generated test role keys and signed
-- payloads for the gate scripts, so no Worker and no web process is ever given
-- its token, and it is never created remotely.
CREATE TABLE IF NOT EXISTS gate_private_state (
  vault TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (vault, name)
);
