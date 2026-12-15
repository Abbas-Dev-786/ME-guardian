# Phase 0 first-tenant migration: the live owner

The live owner (`deployments/live-me.json`, owner `0x4110…b554`, chain 400)
becomes the first tenant. Its current vault and registries stay as the
**legacy entry**, kept for historical verification. Running the migration on
chain 400 needs your approval at each owner transaction, as today.

## Order

The steps depend on each other. Phase 1 supplies the factory and the new
registries. Phase 2 supplies the tenant tables and routes.

1. **Data (Phase 2, additive, through the cutover procedure in the plan):**
   - Apply `0013` to `0016`.
   - Insert the legacy vault into `tenant_vaults` with `source = 'legacy'`.
   - Copy the owner-wide `active_agent_id` into `vault_agents` as the selected
     agent of the legacy vault.
   - Backfill `chain_id = 400` and `vault_address = <legacy vault>` on every
     existing `payment_operations` row for this owner. All of them were made
     against the single configured vault, which the legacy manifest records.
   - Check: the number of backfilled rows equals the owner's operation count,
     and no row is left with a NULL vault.
2. **New vault (after Phase 1):**
   - The owner calls `createVault` on the new factory from their own wallet.
   - Discovery picks up the `VaultCreated` event and adds a `source = 'factory'`
     row.
   - Verify `owner()`, `passportRegistry()` (the new set) and
     `supportedAsset() = 0x0`.
3. **Re-enroll:** enroll the owner's external agent signer on the new
   passport registry. Under decision D2 this is a user-managed key, not the
   hosted signer key. Select it in `vault_agents`.
4. **Suppliers:** supplier proofs are bound to a vault, so create fresh proofs
   for the new vault and approve the payees there. The old proofs stay with the
   legacy vault.
5. **Funds:** follow the existing "Upgrade the testnet vault" runbook steps.
   - Reconcile pending operations on the legacy vault.
   - Recover the remaining balance to the owner and verify the recovery receipt.
   - Deposit into the new vault and set caps.
   - Record both vault addresses and receipts.
6. **Switch:** the owner console defaults to the new vault, and the legacy
   vault stays read-only in the vault list.
7. **Retire the hosted legacy signer:** once no operation can still use the
   legacy vault's hosted agent, remove `GUARDIAN_AGENT_PRIVATE_KEY` from the
   hosted signer and revoke the legacy mandate on chain.

## Rollback

| Step | Rollback |
| --- | --- |
| 1 | Additive: redeploy the previous Workers; the old code ignores the new tables and columns. Restore from the pre-migration `wrangler d1 export` only if data is damaged |
| 2 to 4 | Nothing to undo: the new vault is unfunded and the legacy vault still works |
| 5 | Funds move only through the owner's own `recover` and deposit. If the deposit has not happened, the funds are in the owner's wallet |
| 6 and 7 | Switch the default back. Do not revoke the legacy mandate until the new vault has paid once end to end |

## Evidence

Record in `evidence/phase0/first-tenant-migration.json` (written when the
migration runs):

- row counts before and after step 1;
- both vault addresses;
- the new mandate's agent ID;
- the recovery and deposit receipts;
- one successful payment on the new vault.
