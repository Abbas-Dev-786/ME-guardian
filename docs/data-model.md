# Data model

How data is keyed per vault, which database holds it, and how long it is kept. The tables below were designed first and then built. The SQL shown is the design; the files in `web/migrations/` are the source of truth. Migration `0025` adds a cursor for bounded request recovery scans.

## Tenant key

A tenant resource belongs to a **vault**, identified by `(chain_id, vault_address)`.

- The **owner** is the vault's on-chain `owner()`. It is stored for lookup,
  and always re-checked against chain state before a write.
- A wallet session (`owner_sessions`) proves only "this browser controls
  wallet W". Access to a vault is a separate lookup, so sessions stay keyed by
  wallet address.
- An **agent** is `(chain_id, vault_address, agent_id)`. Agent IDs are global
  in the passport registry, so an agent ID alone never identifies a tenant.

Rule for every route and Worker: resolve `(chain_id, vault_address)` from
trusted server state, never from the request body. Then confirm on chain that
`owner()` equals the session wallet before any owner-only write. The check lives in `web/server/vaults/access.mjs` (`authorizeVaultAccess`) and runs on every owner route.

## Tenant tables (additive migrations, identity database)

**`0013_tenant_vaults.sql`** holds vaults discovered from factory events, plus
the legacy entry.

```sql
CREATE TABLE tenant_vaults (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,          -- lower-case
  owner_address TEXT NOT NULL,          -- lower-case, from VaultCreated, re-checked on chain
  asset_address TEXT NOT NULL,
  registry_set TEXT NOT NULL,           -- approved registry set ID
  source TEXT NOT NULL CHECK (source IN ('factory', 'legacy')),
  created_block INTEGER NOT NULL,
  created_block_hash TEXT NOT NULL,     -- re-checked after reorgs
  created_tx TEXT NOT NULL,
  discovered_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, vault_address)
);
CREATE INDEX tenant_vaults_owner ON tenant_vaults(owner_address);
CREATE TABLE chain_cursors (            -- log indexer progress, one row per stream
  stream TEXT PRIMARY KEY,              -- 'factory:<address>' or 'passport:<address>'
  next_block INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

**`0014_vault_agents.sql`** replaces the owner-wide `active_agent_id`.

```sql
CREATE TABLE vault_agents (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  agent_id TEXT NOT NULL,               -- decimal string, global in the passport registry
  signer_address TEXT NOT NULL,
  enrolled_block INTEGER NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0 CHECK (selected IN (0, 1)),
  PRIMARY KEY (chain_id, vault_address, agent_id)
);
-- At most one selected agent per vault, enforced by the database.
CREATE UNIQUE INDEX vault_agents_one_selected
  ON vault_agents(chain_id, vault_address) WHERE selected = 1;
```

Rows come from `AgentRegistered` logs filtered by the indexed `vault` topic.
The revoked and expiry state is read from `getMandate` when shown.

**`0028_vault_agent_final_state.sql`** caches terminal mandate state. A row is
marked `final_state = 'revoked' | 'expired'` only when `getMandate` shows it at a
block at least `confirmations` deep (revocation is permanent and `expiresAt` is
fixed at enrollment). Final rows are never read from chain again and never count
toward the per-request bound. If the open rows exceed the bound, the list is
`truncated` and Guardian refuses to sign, submit or enroll for that vault.

**`0027_invoice_reference.sql`** adds `payment_operations.invoice_key`, the
sha256 of `chainId|vault|payeeId|normalized invoice reference`. The insert
refuses a second operation with the same key unless the earlier one is in a
status where no funds moved and none can (see `invoiceHolder` in
`web/server/payments/cloudflare-owner-route.mjs`). Agent requests and new owner
payments must carry an invoice reference. An owner operation stored before
references were required keeps resuming without one.

**`0029_monitor_cursor.sql`** adds `monitor_cursors(name, after_key,
updated_at)` and the index `vault_agents_monitor_order`. The ops monitor checks
up to 200 `vault_agents` rows per run after the stored vault address and wraps
to the first vault at the end, so every agent is checked in turn. Until the
migration is applied the monitor checks the first batch only and raises
`monitor-cursor-missing`.

**Jobs `0002_job_retries.sql`** adds `payment_jobs.attempts` and `retry_at`. A
job that ended rate limited (after `retry_at`), provider unavailable, or failed
in processing can be claimed again, up to 5 attempts in total.

**`0015_operation_scope.sql`** adds the tenant columns to payment operations.

```sql
ALTER TABLE payment_operations ADD COLUMN chain_id INTEGER;
ALTER TABLE payment_operations ADD COLUMN vault_address TEXT;
ALTER TABLE payment_operations ADD COLUMN agent_id TEXT;
CREATE INDEX payment_operations_vault
  ON payment_operations(chain_id, vault_address, created_at);
```

The columns are nullable, so the migration stays additive and old code keeps
working, which is what the rollback rule needs. The legacy rows were backfilled
once with the original vault. After that, new code writes all
three columns on insert and refuses rows where they are missing.

`(operation_id, owner_address)` stays the primary key. Operation IDs are
client UUIDs, so the vault check comes from the new columns, not from a key
change. Changing a D1 primary key would mean rebuilding the table, which is a
destructive migration.

**`0016_tenant_limits.sql`** adds per-wallet rate limits and per-tenant gas
accounting.

```sql
CREATE TABLE identity_lookup_budget (   -- replaces the global identity_requests window per wallet
  wallet_address TEXT NOT NULL,
  window_start INTEGER NOT NULL,        -- UTC minute
  requests INTEGER NOT NULL,
  PRIMARY KEY (wallet_address, window_start)
);
CREATE TABLE tenant_gas_ledger (
  chain_id INTEGER NOT NULL,
  vault_address TEXT NOT NULL,
  day_key TEXT NOT NULL,                -- UTC date
  reserved_wei TEXT NOT NULL,           -- decimal string, D1 integers stop at 2^53
  spent_wei TEXT NOT NULL,
  PRIMARY KEY (chain_id, vault_address, day_key)
);
```

Gas is reserved with one guarded `UPDATE ... WHERE` per relay, before a nonce
is reserved. This is the same pattern as the existing daily operation cap in
`insertOperation`, with the D4 per-tenant and global limits.

`vendor_registration_proofs` needs no new column. Its `challenge_id` links to
`vendor_proof_challenges`, which already stores owner, vault and chain. Reads
must join through the challenge.

## Authorization path per resource

| Resource | Store | Authorized by |
| --- | --- | --- |
| Wallet session | `owner_sessions` | Signed SIWE challenge, origin-bound; unchanged |
| Vault list for a wallet | `tenant_vaults` | Session wallet equals `owner_address`, re-checked with `owner()` on chain |
| Vault configuration and owner writes | Chain, through the owner's own wallet | The vault's `onlyOwner`; the app only prepares transactions |
| Agent list and selection | `vault_agents` | Vault access as above; selection is an owner action |
| Payment operation | `payment_operations` (+ transactions) | Vault access; the Workers read vault, agent and owner from the stored row and check them against chain before signing or relaying |
| Model job | `payment_jobs` (jobs DB) | Vault access in the owner route; the jobs Worker matches the stored `(owner, chain, vault)` |
| Supplier proof | `vendor_proof_challenges` + `vendor_registration_proofs` | Vault access; the challenge row carries the vault |
| Identity observation | `identity_observations` | Wallet-scoped: only the session wallet's own record |
| Public verifier | Chain logs + `tenant_vaults` | None needed; it shows only public data and must check the vault against factory events |

## Retention

| Data | Sensitivity | Approved rule |
| --- | --- | --- |
| `owner_challenges` | Low | Delete 1 day after `expires_at` |
| `owner_sessions` | Bearer-token hash | Delete 7 days after `expires_at` |
| `identity_requests` and `identity_lookup_budget` | Low | Delete windows older than 1 hour |
| `identity_observations.private_evidence` | Private ME ID data | Private part cleared 61 days after the check; the digest is kept (`web/server/retention.mjs`) |
| `vendor_registration_proofs` signatures | Supplier signatures | Keep while the payee version is active, plus 90 days. Each run checks up to 25 proofs on chain, least recently checked first, and marks each checked proof (`retention_checked_at`, migration `0026`), so proofs still active or with a failed chain read are retried after the others, at most every 12 hours |
| `payment_jobs.proposal_json` | Business data; no invoice text (only `input_hash` is stored) | Delete 90 days after the job reaches a final state |
| `agent_credentials` | Token hash, scopes | Deleted 90 days after revocation or expiry |
| `agent_proposals` links | Agent-to-job link | Deleted 120 days after creation |
| `mcp_pairing_attempts` | Digests of the device and human codes, signer address, device label, the owner's decision (migration `0031`). No code or credential is stored in the clear | Deleted 1 day after `expires_at`. Attempts last 10 minutes, so finished and abandoned ones go together |
| `payment_operations` and transactions | Audit trail of on-chain actions | Keep; they reference public chain data |

Deletion runs from the `guardian-ops` scheduled Worker (daily, 03:00 to 03:05 UTC). Each rule is a single guarded `DELETE`
with a time bound, so it is safe to retry.
