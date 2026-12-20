# Incident runbook

Scope: the hosted Workers, the shared relayer, the registry set and the D1 databases on Meta Earth Hub testnet (chain 400), native MEC, test funds only. The arena is a separate deployment and is mentioned only where it shares a resource.

Sources: [`design/decisions.md`](../design/decisions.md) (D1 to D9), [`threat-model.md`](../threat-model.md), [`architecture.md`](../architecture.md), [`deployment.md`](../deployment.md), and the code files named in each section. Anything marked **Recommendation** is advice and is not a rule from the code or a decision record. Anything marked **Not in the repo** could not be determined from the repository.

Key rotation steps are in [`key-rotation-runbook.md`](key-rotation-runbook.md). This runbook links to it instead of repeating them.

## 1. Who can do what

Three kinds of actor exist. Most incident actions belong to exactly one of them, and the contracts enforce that.

| Actor | Holds | Can do | Cannot do |
| --- | --- | --- | --- |
| **Owner wallet** (each tenant; for the legacy vault, the project owner) | The key that is `GuardianVault.owner` (immutable) | `setFrozen`, `revoke` mandates, `revokePayee`, `setSpendingCaps`, `recover(recipient, amount)` (also while frozen), `enroll`/replace agents (not while frozen) | Nothing is held by Guardian for it. No operator can act for an owner. |
| **Operator** | Cloudflare account access: Wrangler, Worker secrets, D1 | Platform stop switch, secret rotation, deploys, D1 queries and Time Travel, fund the relayer, read-only chain checks | Freeze, revoke or recover a tenant vault. Rotate an issuer or quarantine an epoch. |
| **Registry admin key holder** | The dedicated admin key (D6). It is not stored on any app machine. | `rotateIssuer`, `quarantineEpoch`, `revokeClaim`, one-time `setPassportRegistry` | Anything on a vault. The admin has no vault powers. |

Two more facts shape every incident:

- `GuardianVault.requestPayment` has no `msg.sender` restriction. Any account can submit a request that is signed by an active mandate's signer. The app, the platform stop switch and the relayer are therefore not a barrier to a holder of an agent key. Only the owner wallet (freeze, revoke) or the vault's caps stop that path. The caps bound the loss; they do not prevent it.
- `AgentPassportRegistry.enroll` requires `msg.sender` to be the vault owner. An unexpected mandate on a vault was therefore created with that owner's key.

## 2. The platform stop switch

Migration `web/migrations/0020_platform_control.sql` adds the singleton table `platform_control` (`payments_paused` 0 or 1, `reason`, `updated_at` in milliseconds). Code: `web/server/payments/platform-control.mjs`.

What the switch stops (each point is a call to `requirePaymentsOpen` or `paymentsPaused`):

- Preparing a payment (`web/server/payments/cloudflare-owner-route.mjs`). The route returns 503 with the reason.
- Accepting an agent signature (`web/server/payments/agent-signature.mjs`). 503.
- Relaying (`web/server/payments/cloudflare-relayer.mjs`). The check runs at the start of every relay, so it also holds an operation whose broadcast was about to start. The arena relayer wraps the same relay code and binds the same database, so it is held too.

What it does not stop:

- Owner wallet actions on chain (freeze, revoke, recover). These never pass through Guardian.
- Direct `requestPayment` calls by a holder of an active mandate key.
- Transactions already broadcast. They can still be mined.
- Stuck-transaction cancellation. `cancelStuckRelays` does not read the switch, so the cron keeps clearing the nonce while payments are paused.
- ME ID lookups, claim signing and enrollment.

Failure behavior: a missing table or row means "not paused" (so a database without migration 0020 is unaffected). Any other read error counts as paused. The switch is not a protection until migration 0020 is applied to the remote database:

```powershell
npx wrangler d1 migrations apply guardian-identity --remote -c web/wrangler.jsonc
```

That needs a D1 Edit token (D8). Revoke it afterwards and note the window in the change log.

### Set the switch (production)

```powershell
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "UPDATE platform_control SET payments_paused=1, reason='<short reason, no secrets>', updated_at=$now WHERE singleton=1"
```

### Check the switch

```powershell
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT payments_paused, reason, updated_at FROM platform_control WHERE singleton=1"
```

Then confirm behavior from outside: preparing a payment through the owner console should return 503 with the reason text.

### Clear the switch

```powershell
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "UPDATE platform_control SET payments_paused=0, reason=NULL, updated_at=$now WHERE singleton=1"
```

Clear it only after the incident's **Verify** step passes. Record who set it, who cleared it, both times and the reason.

### Staging

Use the staging database name and the staged app config. `scripts/prepare-cloudflare-staging.mjs` writes that config into the temporary stage directory printed by `scripts/cloudflare-stage.mjs`; the repository's `web/wrangler.jsonc` names only production.

```powershell
npx wrangler d1 execute guardian-identity-staging --remote -c <stage>\web\wrangler.jsonc --command "UPDATE platform_control SET payments_paused=1, reason='<reason>', updated_at=$now WHERE singleton=1"
```

Staging payments run only while the staging relayer holds test MEC (see [`deployment.md`](../deployment.md)), so the staging switch matters mainly for drills.

## 3. Shared tools for every incident

### Names

| Part | Production Worker | Staging Worker | Config |
| --- | --- | --- | --- |
| App | `guardian-verifier` | `guardian-verifier-staging` | `web/wrangler.jsonc` |
| Identity (holds the issuer key) | `guardian-phase3-identity` | `guardian-identity-staging` | `web/cloudflare/identity-wrangler.jsonc` |
| Signer | `guardian-payment-signer` | `guardian-payment-signer-staging` | `web/cloudflare/payment-signer-wrangler.jsonc` |
| Relayer (no cron; `/cancel-stuck` is called by `guardian-ops`) | `guardian-payment-relayer` | `guardian-payment-relayer-staging` | `web/cloudflare/payment-relayer-wrangler.jsonc` |
| Jobs | `guardian-payment-jobs` | `guardian-payment-jobs-staging` | `web/cloudflare/payment-jobs-wrangler.jsonc` |
| Monitor, stuck-transaction cancellation and retention (cron every 5 minutes; retention daily) | `guardian-ops` | `guardian-ops-staging` | `web/cloudflare/ops-wrangler.jsonc` |

Databases: `guardian-identity` (binding `GUARDIAN_IDENTITY_DB`, used by the app, signer, relayer and retention Workers) and `guardian-jobs` (binding `GUARDIAN_JOBS_DB`, jobs Worker only). Staging: `guardian-identity-staging` and `guardian-jobs-staging`. The signer, relayer, jobs, identity and retention Workers have no public route.

### Look at the logs

Observability is on for every Worker (D9): logs at sampling rate 1, traces at 0.01, query strings redacted. The code logs only phase names and fixed causes, never secrets.

```powershell
npx wrangler tail guardian-payment-relayer --format json
```

### Read the chain

The RPC is `https://beta-hub-8545.explorer-testnet.me`. It returns HTTP 403 to a plain client. Send the same header the Workers send:

```powershell
$headers = @{ "User-Agent" = "Mozilla/5.0 GuardianVerifier/1.0" }
$body = '{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":["<address>","latest"]}'
Invoke-RestMethod -Uri https://beta-hub-8545.explorer-testnet.me -Method Post -Headers $headers -ContentType "application/json" -Body $body
```

Limits that affect investigations (D4, D7): no `txpool_*`, no `debug_traceTransaction`, and `eth_getLogs` rejects ranges over 10,000 blocks.

### Public verifier routes (no wallet, no session)

| Route | Use |
| --- | --- |
| `GET /api/verify/decisions/{txHash}` | Decision for a transaction. The vault is read from the transaction and proven against the approved factories. Any other contract returns `invalid`. |
| `GET /api/verify/mandates/{agentId}?vault=0x...` | One mandate with its owner and vault. |
| `GET /api/verify/vaults/{vault}/mandates` | Every mandate of a vault from `AgentRegistered` logs, with `activeCount`. At most 3 log windows and 50 mandates per request, 20 requests per minute per client IP. Call again while `complete` is false. `truncated: true` means the vault has more than 50 open (not revoked or expired) mandates and some are not listed; `activeCountIsLowerBound: true` (whenever `complete` is false) means `activeCount` counts only the listed ones. Payments and enrollment for such a vault fail closed: Guardian refuses to sign, submit or prepare enrollments until the list is complete. Revoked or expired mandates confirmed at `confirmations` depth are cached as final (`vault_agents.final_state`, migration `0028`) and no longer count toward the bound, so revoking extra mandates clears `truncated`. |

### Queries on the identity database

Payment operations that still hold the shared relayer (the same filter `reserveRelayerNonce` uses in `web/server/payments/cloudflare-relayer-store.mjs`):

```powershell
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT operation_id, owner_address, vault_address, status, relayer_address, relayer_nonce, tx_hash, updated_at FROM payment_operations WHERE signed_raw_tx IS NOT NULL AND status NOT IN ('confirmed-executed','confirmed-denied','reverted','cancelled')"
```

Operations for one vault, newest first:

```powershell
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT operation_id, agent_id, status, request_hash, tx_hash, updated_at FROM payment_operations WHERE vault_address='<vault, lowercase>' ORDER BY updated_at DESC LIMIT 20"
```

These queries return tenant metadata. Do not paste results into public channels.

### Roles to name before real users

**Not in the repo:** the people who fill these roles. **Recommendation:** write names and a second contact for each in a private change log before the first outside user joins.

| Role | Needed for |
| --- | --- |
| Operator on call | Stop switch, secrets, deploys, D1 |
| Second operator | Review of any irreversible step |
| Admin key holder | `rotateIssuer`, `quarantineEpoch` |
| Participant liaison | Telling tenants to freeze, revoke or recover |

## 4. Suspected compromise of the issuer key

**What the key does.** It signs `ME_ID_PRESENT` claims. It lives only in the identity Worker as `GUARDIAN_ISSUER_PRIVATE_KEY` (`web/server/identity/claim-signer.mjs`, `web/cloudflare/identity-worker.mjs`). The web app holds no issuer key (removed from the production app on 2026-12-17).

**What an attacker can do with it.** Sign a claim for any wallet at the current epoch. A claim expires one hour after `checkedAt` (`claim.expiresAt - claim.checkedAt <= 3600` in the registry). A claim only matters at `AgentPassportRegistry.enroll`, and `enroll` can only be called by a vault's owner. So a forged claim lets someone enroll an agent on a vault they own without a real ME ID association. It does not move another tenant's funds. The issuer signer can also call `revokeClaim` for its current epoch, which does not affect existing mandates.

**Detection signals**

- A mandate whose claim has no matching observation. Read the claim from the passport mandate's `claimHash` with `IdentityAttestationRegistry.getClaim(claimHash)`, then compare its `evidenceDigest` with `identity_observations.evidence_digest` for that owner address. A claim the identity Worker never issued has no match.
- `AgentRegistered` events for wallets that never passed the ME ID check in the owner console.
- A key exposure report: a leaked Cloudflare token with Worker edit rights (section 12), a leaked terminal or backup.

**Immediate containment**

1. Set the stop switch if any tenant payment could be affected. Forged claims alone do not move funds, so this is a precaution while you work out the scope. **Recommendation.**
2. Tell the admin key holder. Only the admin can rotate or quarantine.

**Recovery** (admin key holder with an operator)

1. Generate a new issuer key and follow [`key-rotation-runbook.md`](key-rotation-runbook.md), section "Issuer key". `rotateIssuer` raises the epoch by one and sets the new signer. From that block, `consumeClaim` rejects every claim signed for the old epoch (`claim.epoch != issuer.epoch`), so the stolen key can no longer enroll anything.
2. Decide on quarantine of the old epoch:
   - `quarantineEpoch(issuerId, oldEpoch)` makes the vault deny every request from every mandate enrolled under that epoch (reason `ISSUER_EPOCH_QUARANTINED`, `PolicyChecks.sol`). It cannot tell honest mandates from forged ones.
   - There is no function to undo a quarantine.
   - Honest tenants must then enroll a new mandate (replacing the old one) with a claim from the new epoch. Owner recovery is not affected.
   - Quarantine only if forged mandates exist or cannot be ruled out. If you can list the forged mandates, ask their owners to revoke them. Revocation is the owner's action, and you cannot do it for them.
3. Rotate on every registry set that shares this issuer ID. One issuer key serves set-1 and the legacy registries. `web/scripts/register-issuer.mjs` handles registry sets in the platform manifest. The legacy registries' admin is the live owner wallet, and no script in the repo rotates them. **Not in the repo:** a legacy rotation command.
4. Remove the old key from every place that held it. See the key-rotation runbook.

**Verification**

- `issuers(issuerId)` on each registry returns the new signer and epoch + 1. Dry-run `register-issuer.mjs` with the new address and expect `Already registered`.
- A test enrollment on a test vault succeeds with a claim from the identity Worker.
- A claim signed with the old key and the old epoch fails `consumeClaim`.
- `wrangler secret list` for the app and the identity Worker shows the key only where intended.

**Who:** admin key holder (rotate, quarantine) and operator (secret, verification). Owners revoke or replace their own mandates.

## 5. Registry admin key lost or compromised

**Facts from the contract.** `IdentityAttestationRegistry.admin` is `immutable`. No function changes it. Only the admin can call `rotateIssuer` and `quarantineEpoch`. The admin has no power over vaults, mandates or funds. D6 in [`design/decisions.md`](../design/decisions.md) records the single-key design and the accepted risk.

### 5a. Key lost (no attacker)

**Consequences, stated plainly**

- `rotateIssuer` and `quarantineEpoch` can never be called again on that registry set. The issuer key can never be replaced there, and a compromised issuer can never be contained on chain.
- Everything else keeps working. Vaults, mandates, payments, freeze, revoke and recover do not use the admin.
- The only fix is a new registry set and a tenant migration (below). This is a planned cost of D6, not a bug.

**Detection:** the holder cannot produce the key, or a hardware or backup failure is confirmed. **Not in the repo:** where the key is kept. D6 says it is a dedicated key kept off the app machines, and says nothing about backups.

**Containment:** none needed immediately. Pause enrollment of new tenants onto this set. **Recommendation:** pause onboarding until the migration plan is chosen.

**Recovery: new registry set and tenant migration**

1. Generate a new dedicated admin key under the D6 conditions (not the owner, issuer, relayer or any tenant key; never in Cloudflare secrets, `.env` files or the repo).
2. Build the contracts (`forge build --root contracts`) and deploy a new set:

   ```powershell
   $env:ADMIN_KEY = "0x..."   # the new dedicated admin key, only for this command
   node web/scripts/deploy-registry-set.mjs --rpc https://beta-hub-8545.explorer-testnet.me --id set-2 --out deployments/platform-set-2.json --accept-single-admin-key
   Remove-Item Env:ADMIN_KEY
   ```

   The script deploys `IdentityAttestationRegistry`, `AgentPassportRegistry` and `GuardianVaultFactory`, links the passport registry and writes a manifest with only the new set. Merging it into the live platform manifest (`deployments/platform-live-me.json`) is manual.
3. Register the issuer on the new set (`web/scripts/register-issuer.mjs --set set-2 ...`, dry run first, then `--send`).
4. Check that `admin()` on the new identity registry equals the new admin address, and record the address in the platform manifest notes (D6).
5. Add the set to the approved list: put the merged manifest in `GUARDIAN_PLATFORM_JSON` in the public config, then prepare and deploy a release (`scripts/prepare-cloudflare-release.mjs`). A vault must use an approved set, and the old set can stay approved for historical verification.
6. Migrate each tenant. A vault embeds its passport registry as an immutable, so a tenant cannot move an existing vault to a new set. Each owner creates a new vault through the new factory, uses `recover` on the old vault to move funds, re-enrolls an agent with a claim from the new set, and re-approves payees. This is the same pattern as "Replacing a vault" in [`deployment.md`](../deployment.md).
7. Take the old set out of the onboarding path. Keep it listed only for verification.

**Verification:** each migrated tenant shows a new vault under the new `registry_set` in `GET /api/owner/vaults`, the verifier resolves its decisions, and the old vaults hold zero balance.

**Who:** new admin key holder and operator; every tenant (owner wallet) for its own vault.

### 5b. Key compromised (attacker holds it)

**What the attacker can do**

| Call | Effect |
| --- | --- |
| `rotateIssuer(issuerId, attackerSigner)` | Raises the epoch and swaps the signer. The identity Worker then refuses to sign ("Configured attester does not match the current authorized issuer"), so onboarding stops. The attacker can forge claims, with the same limits as in section 4. Mandates enrolled under earlier epochs keep working. |
| `quarantineEpoch(issuerId, epoch)` | Every mandate enrolled under that epoch is denied. This is a denial of service for every affected tenant. No funds move. |
| `revokeClaim(...)` | Revokes one claim. Existing mandates are unaffected. |
| Vault calls | Not possible. |

**Honest consequence.** The admin is immutable, so the attacker keeps these powers forever on that set. There is no on-chain way to remove them, and `quarantineEpoch` is the only on-chain containment of a compromised issuer, and only the holder of the admin key can call it. If the attacker holds the key, you do not.

**Detection signals**

- `IssuerRotated`, `EpochQuarantined` or `ClaimRevoked` events on the registry that the operators did not send.
- Payments denied with reason `ISSUER_EPOCH_QUARANTINED` across many tenants.
- The identity Worker refusing claims after an unplanned epoch change. Compare `issuers(issuerId)` with the identity Worker's signer address.

**Immediate containment**

1. Set the stop switch if tenants report denials, so payments do not queue against a state you do not control. **Recommendation.**
2. Stop onboarding to this set.
3. Tell tenants, through the participant liaison, that owner recovery still works and how to use it.

**Recovery:** the same as 5a, steps 1 to 7, with these differences: move quickly, and tell tenants to recover funds from old vaults when they create new ones. Record how the key was exposed, so the new key does not share the weakness.

**Verification:** as in 5a, plus a check that the new identity Worker signer matches the new set's `issuers()` entry, and that no new vault is created on the old factory by Guardian-run flows.

**Who:** a new admin key holder and the operator; every tenant. The compromised key's holder cannot help on chain.

## 6. Relayer key compromised, or relayer out of gas

**What the key does.** `GUARDIAN_RELAYER_PRIVATE_KEY` signs the transactions that submit already-signed payment intents. It sits only in the relayer Worker (`web/server/payments/cloudflare-relayer.mjs`, `relayer-cancel.mjs`). It has no owner, policy or mandate authority. The vault checks the agent's signature and mandate on chain.

### 6a. Compromise

**What an attacker can do**

- Spend the relayer's gas balance.
- Send transactions from the relayer address and use its nonces. A different call on a nonce that Guardian reserved ends the operation as `replaced`, which blocks the shared lane until an operator reviews it ([`deployment.md`](../deployment.md#payment-recovery)).
- Submit a signed intent they can see. The vault would still apply every check, and only an unexpired intent signed by an active mandate can execute.
- Not: sign an intent, change a policy or move vault funds.

**Detection signals**

- Relayer address balance drops without matching `payment_operations` rows.
- Transactions from the relayer address that no operation row explains. Compare the address's transactions with `payment_operation_transactions`.
- Operations in `replaced`.
- The error `Configured relayer key does not match its released address`. The relayer raises it when `GUARDIAN_EXPECTED_RELAYER_ADDRESS` is set and the installed key derives a different address. It points to a swapped secret.

**Immediate containment**

1. Set the stop switch.
2. Do not top up the old address. The exposure is test MEC, and the gas ceilings are small (D4 limits one transaction to 3,000,000,000 wei).

**Recovery**

1. Follow [`key-rotation-runbook.md`](key-rotation-runbook.md), section "Relayer key". It covers funding the new address, the secret and the expected-address variable.
2. Resolve operations signed by the old relayer address. The nonce lane and the cancellation query are keyed by `relayer_address`, so rows from the old address no longer block the new lane, and the cron will not cancel them. Reconcile each one from the chain, or leave `replaced` and `submission-unknown` rows documented. **Not in the repo:** a supported command for clearing a `replaced` row. Do not edit the row without canonical chain evidence.
3. Clear the stop switch after verification.

**Verification:** `GET` balance of the new address matches the funding; one test payment on the legacy vault reaches `confirmed-executed` with `relayer_address` equal to the new address; the old address has no pending transactions.

**Who:** operator. Tenants need not act.

### 6b. Out of gas

**Signals**

- Error `Relayer gas budget is insufficient`. The relayer raises it when the address balance is below `gas limit x max fee`. With the D4 values (300,000 gas, 10,000 wei) that is 3,000,000,000 wei.
- Error `Daily relayer gas budget for this vault is used up`. This is not a balance problem. The per-vault daily budget (default 30,000,000,000 wei) or the global budget (default 1,000,000,000,000 wei) is used up for the UTC day (`web/server/payments/tenant-gas.mjs`).

**Containment:** none needed. Both checks run before a nonce is reserved, so a failure here never holds the shared lane.

**Recovery**

- Balance: send test MEC to the relayer address from any funded wallet. Anyone can fund it.
- Budget, one vault: wait for the UTC day to roll over. Before raising any limit, check whether that vault's usage looks like abuse.
- Budget, global: raise `GUARDIAN_RELAYER_GLOBAL_DAILY_WEI` only on purpose (D4: about 33 tenants at full use). It is a public variable on the relayer Worker, so change the public config and redeploy. Both limits must be positive integers below 2^53.

**Verification:** the next prepared payment reaches `submitted`; the gas ledger shows the day's totals:

```powershell
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT vault_address, reserved_wei, spent_wei FROM tenant_gas_ledger WHERE day_key='<YYYY-MM-DD>'"
```

**Who:** operator.

## 7. Stuck shared relayer nonce

**Why it happens.** The relayer allows one unconfirmed transaction at a time. Every tenant shares the lane. A payment that is not mined holds it. The D4 timeout is the intent deadline plus 120 seconds. The signer only signs intents that expire within 600 seconds, so a stuck transaction blocks the lane for about 12 minutes at most.

**Automatic handling** (`web/server/payments/relayer-cancel.mjs`, `cancelStuckRelays`). The `guardian-ops` Worker calls it every 5 minutes through the relayer's private `/cancel-stuck`, when a relay finds the nonce held, and on the private `POST /cancel-stuck`. For an operation in `submitted`, `submission-unknown` or `dropped` whose deadline plus 120 seconds has passed:

- It signs a 0-value transfer from the relayer to itself on the same nonce, with a fee at least 12.5% higher than the original or the current estimate, whichever is higher.
- It records `status=cancelling` before broadcasting, and rebroadcasts the stored cancellation on later runs.
- If the cancellation mines, the operation ends as `cancelled` and the tenant's gas reservation is settled at its cost. If the original mines first, the operation returns to `submitted` and is reconciled as usual.
- It skips a cancellation whose fee would exceed `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI` (10,000 wei in D4) and records the reason `fee-ceiling` in the `/cancel-stuck` response only.
- A replacement that Guardian did not send ends as `replaced`. That state keeps blocking until an operator reviews it.

The stop switch does not pause this cron.

**Detection signals**

- Tenants see their payment stay in a non-final state past 12 minutes, or another tenant's payment cannot start while one is held.
- The blocking-operations query in section 3 returns a row older than 720 seconds.
- Relayer logs show `Stuck relay check failed`. That is the only line the cron logs, and only on error.

**Immediate containment**

1. If the row stays more than about 5 minutes past the 720-second mark, set the stop switch so no new payment queues behind it. **Recommendation.**
2. Identify the cause from the row's `status`:

| Status | Meaning | Action |
| --- | --- | --- |
| `submitted`, `submission-unknown`, `dropped`, within 720 s | Waiting for the timeout | Wait. The cron will cancel it. |
| Same, past 720 s, repeated | Cancellation is failing. Likely `fee-ceiling`, an RPC failure, or the cron not running. | Check the relayer logs and the RPC (section 10). Compare the network fee with the 10,000 wei ceiling. Raise `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI` and `GUARDIAN_RELAYER_MAX_COST_WEI` together only by decision, then redeploy. |
| `cancelling` | A cancellation is in the pool | Wait. The next cron run settles it. |
| `replaced` | Another transaction used the nonce | Verify on chain which transaction mined and whether it was Guardian's. Do not clear state or reuse the nonce without that evidence. |

**Recovery:** let the cancellation mine. Do not create a second operation for the same payment until the original nonce is reconciled; retry the original operation to rebroadcast the same signed transaction ([`deployment.md`](../deployment.md#payment-recovery)).

**Verification**

- The blocking-operations query returns no row.
- The affected operation shows `cancelled` or a final decision state.
- The next payment from another tenant reaches `submitted`.
- `payment_relayer_state.next_nonce` for the relayer is not behind the chain nonce. The nonce reservation uses the larger of the two, so it self-corrects.

**Who:** operator. A tenant can only wait or retry the same operation ID.

## 8. A tenant reports an unexpected payment

**Decision first: did the payment go through Guardian?** Take the transaction hash from the tenant. Open `GET /api/verify/decisions/{txHash}` and read the decision, agent ID, payee and amount. Then look for an operation row by `request_hash` or `tx_hash`.

- A row exists: the payment was prepared by the owner console and relayed. Look at who approved the payee and who signed.
- No row: a signer called the vault directly. That signer is an active mandate on that vault, because the vault checks the signature against the mandate. The app and the stop switch were not involved.

**Immediate containment** (all owner wallet actions; the operator cannot do them)

1. **Freeze** the vault (`setFrozen(true)`). The next request is denied and `policyVersion` increases, so already-signed intents become stale. Freezing does not block revoke, `revokePayee` or recover.
2. **Revoke** every mandate you cannot explain, using the owner console's **Agent mandates** list and **Revoke** button (`POST /api/owner/agents/revoke` prepares the owner's `revoke` transaction), or call `AgentPassportRegistry.revoke(agentId)` from the owner wallet. Revocation is permanent. It works while frozen.
3. **Revoke the payee** (`revokePayee`) if the payee or its payout address is the problem. It works while frozen.
4. Operator: set the stop switch if more than one tenant could be affected, or if the cause may be the platform. For a single tenant, the switch is not needed, since the owner's freeze already blocks that vault.

**Recovery**

1. **Recover** the funds (`recover(recipient, amount)`, owner only, to an address the owner chooses). It works while frozen. `evidence/arena-acceptance-live.json` records a recovery on the arena vault while it was frozen.
2. Find the cause:
   - Agent key stolen or misused: replace the agent. Enrollment needs the vault unfrozen, so revoke the old mandate first and enroll a new signer after unfreezing (key-rotation runbook, section "Tenant agent keys").
   - Wrong payee approved by the owner: revoke the payee, then re-approve with the full address check.
   - Owner key compromised: the vault owner is immutable. An attacker with the owner key controls the vault. Guardian cannot help on chain. The tenant must treat that vault as lost.
3. Unfreeze (`setFrozen(false)`) only when the cause is closed. This also raises `policyVersion`.

**Evidence to keep (verifier and D1)**

- The verifier decision for the transaction and for any related request, with the chain receipt.
- `PaymentDecisionContext` for the request: payee version, payout address and the `policyVersion` at decision time.
- `GET /api/verify/vaults/{vault}/mandates` before and after the revoke.
- The operation row for the vault (section 3 query).
- Do not export private invoice text or identity evidence into the report. The jobs store keeps only `input_hash` for invoice text, and the verifier drops private evidence and signatures.

**Verification:** `frozen()` reads true (or false after the controlled unfreeze), `activeCount` shows only expected mandates, a test request from a revoked mandate is denied `MANDATE_REVOKED`, the balance matches the expected figure, and the operation rows and chain agree.

**Who:** owner wallet for freeze, revoke, revoke payee, recover. Operator for the stop switch, evidence and the cause analysis.

## 9. Multiple active mandates on a vault

**Rule.** The app permits one active mandate per vault (D3, `web/server/vaults/mandates.mjs`). The contracts do not. Anyone with the owner key can enroll more by calling the registry directly.

**Detection signals**

- Payment preparation or agent signature submission returns `409` with the list of active mandates.
- The owner console's **Agent mandates** list shows a warning when more than one is active.
- `GET /api/verify/vaults/{vault}/mandates` returns `activeCount` above 1.

**Immediate containment**

1. The app already blocks app-managed signing and submission for that vault. Other tenants are unaffected.
2. A direct contract request from any active mandate can still pass. If the extra mandate is not recognized, the owner freezes the vault first (section 8), then revokes it.
3. The operator needs no platform action unless several vaults show this at once. In that case, treat it as a possible owner-side compromise campaign and consider the stop switch.

**Recovery**

1. The owner revokes every mandate except the one that should be active (`revoke` through the owner console, or directly). Because `enroll` requires the vault owner as caller, ask the owner how the second mandate was created.
2. If the owner wants a different agent, use the replace path (`enroll` with `replacesAgentId`), which revokes the old mandate in the same transaction.
3. The app resumes signing once exactly one mandate is active and it is the selected agent.

**Verification:** `activeCount` is 1; preparing a payment no longer returns `409`; a request from the revoked mandate is denied `MANDATE_REVOKED`.

**Who:** owner wallet. Operator only informs the tenant and checks the verifier.

## 10. RPC outage

**Impact (from the code and docs)**

- Owner routes, the signer and the relayer verify state on chain. They fail closed with errors.
- The jobs Worker has no RPC, so invoice proposals keep working. The payment request that follows still needs the RPC ([`deployment.md`](../deployment.md#payment-recovery)).
- A broadcast whose response is lost becomes `submission-unknown`. Without `txpool_*` on this RPC, `dropped` cannot be proven, so the row stays `submission-unknown` until chain data is available.
- Vault discovery and mandate listing read logs and stop. The verifier cannot resolve decisions.
- Intents expire in at most 600 seconds. During a long outage, in-flight payments will expire and then be cancelled or denied after recovery.
- The RPC returned HTTP 403 during preflight on 2026-12-14 until the Workers sent a `User-Agent: Mozilla/5.0 GuardianVerifier/1.0` header ([`deployment.md`](../deployment.md#payment-recovery)). A header change on the provider side can look like an outage.

**Detection signals:** 503 or "RPC" failures on owner routes, relayer error logs, a failed call from section 3 (`eth_blockNumber`), and `Worker RPC chain mismatch` errors if the endpoint returns the wrong chain ID (the Workers require chain 400).

**Immediate containment**

1. Test the RPC with the header from section 3. If a plain request gets 403 but the header request works, the cause is the header, not an outage.
2. If the outage lasts more than a few minutes, set the stop switch so no new operations start. **Recommendation.** Cancellation still runs, and it needs the RPC.
3. Tell tenants not to create new operation IDs for a payment whose status is unknown. Retrying the same operation ID rebroadcasts the same signed transaction.

**Recovery**

- Wait for the provider. If it stays down, change `EVM_RPC_URL` (public variable on the app, signer, relayer and identity Workers; `GUARDIAN_ARENA_RPC_URL` for the arena) in the public config and redeploy through the isolated stage. **Not in the repo:** a second RPC provider for chain 400. The repo names one endpoint only.
- After recovery, wait for the relayer cron to cancel anything past its deadline plus 120 seconds, then clear the stop switch.

**Verification:** `eth_chainId` returns 400 (hex `0x190`); the block number advances; an old `submission-unknown` operation reaches a final state; the verifier resolves a recent transaction.

**Who:** operator.

## 11. D1 outage or corruption

**Impact.** The app, signer, relayer and identity-database reads all depend on D1. During an outage nothing is prepared, signed or relayed. The stop switch reads fail closed (a read error counts as paused), except for a missing table. Chain state and owner wallet actions are unaffected.

**Detection signals:** 5xx from owner routes, D1 errors in Worker logs, row counts that fall, rows that do not match the chain (for example a `vault_agents` row whose mandate is not on chain), or a failed integrity check after a change.

**Immediate containment**

1. Set the stop switch if the database is readable. If it is not, the code already treats the failed read as paused.
2. Stop all migrations and manual writes. Do not repair rows by hand before you hold an export.
3. Take an export for evidence, if the database is readable:

   ```powershell
   npx wrangler d1 export guardian-identity --remote --output guardian-identity-incident.sql -c web/wrangler.jsonc
   ```

   Keep the file offline. It holds tenant data, including private identity evidence. Delete it when the incident closes.
4. If the scheduled Worker (`guardian-ops`) is running, pause its cron first. It deletes data on a schedule (rules in [`data-model.md`](../data-model.md), code in `web/server/retention.mjs`), and you do not want it to run against a half-restored database. Remove the `triggers.crons` entry in `web/cloudflare/ops-wrangler.jsonc` and redeploy, or disable the trigger in the dashboard. Put the cron back when the incident closes.

**Recovery: Time Travel**

```powershell
npx wrangler d1 time-travel info guardian-identity -c web/wrangler.jsonc
npx wrangler d1 time-travel info guardian-identity -c web/wrangler.jsonc --timestamp=<ISO-8601 time just before the damage>
npx wrangler d1 time-travel restore guardian-identity -c web/wrangler.jsonc --timestamp=<ISO-8601 time just before the damage>
```

`--bookmark=<id>` replaces `--timestamp`. Each restore prints the bookmark of the state it replaced. Save it: it is the undo. Record a bookmark before each production migration ([`deployment.md`](../deployment.md)). For the jobs database use `guardian-jobs` with `-c web/cloudflare/payment-jobs-wrangler.jsonc`. Cloudflare limits how far back Time Travel reaches (30 days on the paid plan, 7 on the free plan, as Cloudflare documents it; **confirm for this account**).

A restore replaces the whole database and has these consequences:

| Effect | What to do |
| --- | --- |
| Operations created after the restore point are gone from D1, but their transactions may be on chain. | For each relayed transaction after the restore point, find it on chain from the relayer address and the vault's events. The vault's per-intent nonce is single-use, so a repeated intent cannot pay twice. Tell affected tenants to check their balance and the verifier. |
| `payment_relayer_state` rolls back. | The nonce reservation uses the larger of the stored value and the chain's pending nonce, so it self-corrects. Check the next relay. |
| `tenant_gas_ledger` rolls back. | Daily budgets undercount for the rest of the UTC day. Accept it, or hold payments until the next UTC day. |
| `platform_control` rolls back. | Re-check the stop switch and set it to the state you want. |
| Data the retention Worker deleted comes back (expired sessions, private evidence past its retention). | Run the retention Worker once after the restore, before clearing the incident (it runs on its daily cron; a manual run needs a deploy or the dashboard's trigger test). Its rules are guarded and time-bound, so a rerun is safe. |
| Sessions restored from before the point may include expired or revoked sessions. | Sessions are bearer-token hashes with an `expires_at`. Delete sessions older than their expiry, or require sign-in again. |

If D1 as a whole is down at Cloudflare, nothing local fixes it. Wait, keep the stop switch's fail-closed behavior in mind, and watch the Cloudflare status page.

**Verification**

- Row counts compare with the last recorded counts (take them before every change; the migration sequence in the plan asks for this).
- Every `tenant_vaults` row still passes on-chain verification (`owner()`, factory event). `vault_agents` rows match the `AgentRegistered` logs.
- No blocking-operations rows remain unexplained.
- Migrations table is complete: `SELECT name FROM d1_migrations ORDER BY id`.
- One synthetic payment on the legacy vault reaches a final state before the switch is cleared.

**Who:** operator (D1 Edit token for the restore window, revoked afterwards per D8).

## 12. Cloudflare token leak

**Scope.** D1 tokens have only two permission groups, **D1 Read** and **D1 Edit**, and both cover the whole account (D8). Staging and production run in one account (the deviation recorded in D8). A leaked token therefore reaches both.

**What each leaked token allows**

| Token | Attacker can |
| --- | --- |
| D1 Read | Read every tenant's data, including `identity_observations.private_evidence` and supplier signatures. They cannot read keys, since keys are never stored in D1. |
| D1 Edit | The above, and change any row: unpause payments, alter `tenant_vaults`, `vault_agents`, `payment_operations`. The signer and relayer still check chain state before they act, so row edits cannot make them sign for another vault (T2, T3). |
| Workers edit or deploy | Deploy different code to any Worker. New code runs with the Worker's secrets and bindings, so it could use or exfiltrate every secret on that Worker. Treat all secrets on every Worker the token can reach as exposed. |

**Detection signals:** an unexpected deployment or version (`npx wrangler deployments list -c <config>`), unexpected entries in the account audit log (Cloudflare dashboard, Manage Account, Audit Logs), a changed `platform_control` row, new rows you cannot explain, or a token seen in a repo, ticket, log or chat.

**Immediate containment**

1. Set the stop switch (if the token can edit D1, check afterwards that it is still set).
2. Revoke the leaked token in the dashboard (My Profile, API Tokens). If you do not know which token leaked, revoke all operator tokens and create new ones.
3. Run `npx wrangler logout` on any machine that might hold the OAuth login, then log in again.
4. Create a replacement token with the least permission that fits the work. **Recommendation:** use D1 Read for routine inspection and a short-lived D1 Edit token only for a change window (D8).

**Recovery**

1. List recent deployments for each Worker and compare them with your change log:

   ```powershell
   npx wrangler deployments list -c web/wrangler.jsonc
   npx wrangler deployments list -c web/cloudflare/payment-relayer-wrangler.jsonc
   ```

   Repeat for the identity, signer and jobs Workers. Redeploy a known-good version if anything is unexplained.
2. List secrets by name only (`npx wrangler secret list -c <config>`), looking for additions.
3. If the token could edit Workers, rotate every secret on every Worker it could reach, in the order set in the key-rotation runbook, section "Full rotation order". That includes the issuer key (new `rotateIssuer`, which needs the admin key), the relayer key and the legacy agent key. The admin key is not in Cloudflare and is not exposed by this incident.
4. If the token could write D1, compare the database with the last export and with the chain. Restore with Time Travel (section 11) if the data was changed.
5. If the token could read D1, treat private identity evidence and supplier signatures as exposed. Notify affected participants. **Recommendation.**

**Verification:** the leaked token is rejected (`npx wrangler whoami` with the old token fails); `secret list` matches the expected names; `platform_control`, `tenant_vaults` and the migration table match your records; one synthetic payment passes; the audit log shows no activity after revocation.

**Who:** operator. Admin key holder only if the issuer key must rotate.

## 13. ME ID lookup cost spike

**Why it matters.** Each lookup can incur a fee. **Not in the repo:** the fee amount and how it is billed.

**Controls in code**

| Control | Limit | Where |
| --- | --- | --- |
| Per wallet | 6 lookups per minute (`WALLET_LOOKUPS_PER_MINUTE`) | `web/server/identity/lookup-budget.mjs`, table `identity_lookup_budget` |
| Global | 120 lookups per rolling 60 seconds | `web/server/identity/cloudflare-http.mjs`, table `identity_requests` |

At the global limit the worst case is 7,200 lookups an hour. These limits are constants in the code. Changing them needs a code change and a release.

**Detection signals**

```powershell
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT COUNT(*) AS lookups_last_minute FROM identity_requests"
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT wallet_address, SUM(requests) AS requests FROM identity_lookup_budget GROUP BY wallet_address ORDER BY requests DESC LIMIT 10"
```

Both tables keep only recent windows, since the code deletes old rows (the first after 60 seconds, the second after 5 minutes), and the retention rule removes anything older than an hour. Also watch the identity Worker logs for repeated `Identity lookup error` lines, and the ME provider's billing, where available.

Many wallets, each below its own limit, is the pattern the per-wallet limit cannot stop. The global limit bounds the total.

**Immediate containment**

1. Identify whether the traffic comes from many wallets, one wallet, or retries after errors.
2. If cost is the concern and the global limit is not enough, block lookups at the identity Worker by removing its service token. This stops all lookups and all claim signing, so it also stops enrollment. It does not touch payments or owner wallet actions. **Recommendation:**

   ```powershell
   npx wrangler secret delete GUARDIAN_IDENTITY_SERVICE_TOKEN -c web/cloudflare/identity-wrangler.jsonc
   ```

   The Worker then answers 401 to the app (`authorizedPaymentWorkerRequest` rejects a missing secret). To restore, put the same token back on both the identity Worker and the app (key-rotation runbook, "Service tokens").
3. The stop switch does not affect lookups. Use it only if payments are also involved.

**Recovery:** find the source (a script, a loop, a participant). Block or contact it. Restore the token. If the global limit is too high for the budget, plan a code change to lower it, and record the decision.

**Verification:** `lookups_last_minute` returns to normal, no wallet sits at its limit, enrollment works again for a test wallet.

**Who:** operator.

## 14. After every incident

1. Write down: time of detection, signal, who acted, every command run, the stop switch's start and end, and the evidence kept.
2. Revoke any short-lived D1 Edit token created for the response, and note the revocation (D8).
3. Delete incident exports once the review is done.
4. Add the lesson to this runbook through a written change.
5. If a tenant lost test funds, record the amount and the cause in your incident notes.

## 15. What this runbook could not determine from the repo

- Who holds each role, and how to reach them.
- Where the admin key is kept and whether a backup exists.
- A command to rotate the legacy registries' issuer, and a supported way to clear a `replaced` operation.
- Whether `guardian-ops` is deployed in production. It runs the identity retention rules, and the jobs rule through the jobs Worker's `/retention`.
- A second RPC endpoint for chain 400, and the ME ID lookup fee.
- Time Travel retention on this Cloudflare account.
