# Phase 4 key and secret rotation runbook

Scope: every key and secret in the multi-user release on chain 400. The runbook names where each one lives, how to replace it, in what order, and how to check the result. It is explicit about the two keys that cannot be rotated.

Sources: `docs/phase0/01-decisions.md` (D2, D4, D6, D8, D9), `docs/phase0/04-threat-model.md`, `docs/phase2/rollout.md`, `docs/phase3/README.md`, `docs/cloudflare-staging.md`, `docs/phase03-release-runbook.md`, and the code named in each section. **Recommendation** marks advice that no decision record or code requires. **Not in the repo** marks something the repository does not settle.

Incident procedures that call for a rotation are in [`incident-runbook.md`](incident-runbook.md). That runbook also describes the platform stop switch used below.

## 1. Inventory

| # | Key or secret | Lives in | Secret name | Rotatable? | Section |
| --- | --- | --- | --- | --- | --- |
| 1 | Registry admin key | Held offline by the admin key holder. Never in Cloudflare, `.env` or the repo (D6). | `ADMIN_KEY` (only as a shell variable for one command) | **No.** `admin` is `immutable` in `IdentityAttestationRegistry`. | 4 |
| 2 | Issuer key | Identity Worker | `GUARDIAN_ISSUER_PRIVATE_KEY` | Yes, by an admin `rotateIssuer` plus a new secret | 5 |
| 3 | Relayer key | Relayer Worker | `GUARDIAN_RELAYER_PRIVATE_KEY` | Yes | 6 |
| 4 | Hosted legacy agent key | Signer Worker | `GUARDIAN_AGENT_PRIVATE_KEY` | Yes, with an owner-wallet mandate replacement | 7 |
| 5 | Tenant agent keys | The tenant. Guardian holds none (D2). | None in Guardian | Yes, by the tenant, with an owner-wallet mandate replacement | 8 |
| 6 | Vault owner key | The tenant's wallet | None in Guardian | **No.** `GuardianVault.owner` is `immutable`. | 9 |
| 7 | Service tokens | Each private Worker and the app | `GUARDIAN_IDENTITY_SERVICE_TOKEN`, `GUARDIAN_SIGNER_SERVICE_TOKEN`, `GUARDIAN_RELAYER_SERVICE_TOKEN`, `GUARDIAN_JOBS_SERVICE_TOKEN` | Yes | 10 |
| 8 | Groq key | Jobs Worker only | `GROQ_API_KEY` | Yes | 11 |
| 9 | Cloudflare API and D1 tokens | The operator's environment | `CLOUDFLARE_API_TOKEN` (and the Wrangler login) | Yes | 12 |
| 10 | Turnstile secret | App (arena only) | `TURNSTILE_SECRET` | Yes | 13 |
| 11 | Arena secrets | App and arena Workers | See section 14 | Yes | 14 |
| 12 | Local role tokens | `.guardian/*.env` on the operator machine | `GUARDIAN_D1_*_TOKEN`, `GUARDIAN_*_AUTH_TOKEN` | Yes | 15 |

The web app holds no issuer key in a release where `GUARDIAN_PLATFORM_JSON` is set and `docs/phase2/rollout.md` step 4 is done. Until step 4 is done on production, the production app still holds `GUARDIAN_ISSUER_PRIVATE_KEY` as well, and a rotation must replace it there too. Staging already holds it only on the identity Worker.

The scheduled Worker `guardian-ops` (`web/cloudflare/ops-wrangler.jsonc`; retention runs in the daily 03:00–03:05 UTC window of its 5-minute cron) binds `guardian-identity` and has one public variable, `EVM_RPC_URL`. Its config names no secret, so it has no row here. If a secret is added later, add a row.

### Where each Worker is configured

| Worker | Production name | Staging name | Config |
| --- | --- | --- | --- |
| App | `guardian-verifier` | `guardian-verifier-staging` | `web/wrangler.jsonc` |
| Identity | `guardian-phase3-identity` | `guardian-identity-staging` | `web/cloudflare/identity-wrangler.jsonc` |
| Signer | `guardian-payment-signer` | `guardian-payment-signer-staging` | `web/cloudflare/payment-signer-wrangler.jsonc` |
| Relayer | `guardian-payment-relayer` | `guardian-payment-relayer-staging` | `web/cloudflare/payment-relayer-wrangler.jsonc` |
| Jobs | `guardian-payment-jobs` | `guardian-payment-jobs-staging` | `web/cloudflare/payment-jobs-wrangler.jsonc` |

For staging, the renamed configs exist only in the temporary stage directory that `node scripts/cloudflare-stage.mjs` prints and `scripts/prepare-cloudflare-staging.mjs` rewrites. Use `-c <stage>\web\wrangler.jsonc` (and the matching `web\cloudflare\...` file), or pass the Worker name: `npx wrangler secret put NAME --name guardian-payment-signer-staging`. Never run a production command against a staging name by editing the repo configs. The staging script refuses a config that still names a production Worker or database ID.

## 2. Rules for every rotation

1. **Never put a secret in a Wrangler `vars` block, a build file, a document, a ticket, or a shell history line.** Cloudflare secrets only (`docs/cloudflare-staging.md`).
2. **Generate on the operator machine, use once, and clear.** Use `$env:` variables for the shortest time possible and remove them (`Remove-Item Env:NAME`).
3. **Write down what changed**, with time, who did it, and the verification result. Do not write values.
4. **Use the stop switch when payments depend on the key.** Set and clear it as in `incident-runbook.md`, section 2.
5. **Rotate staging first**, when the secret exists in both, and run the check there.
6. **The Worker version changes on each `secret put`.** Wrangler deploys a new version immediately. To undo a secret change, put the old value back. You can only do that if you still hold it, so keep the old value until the new one is verified, then destroy it.
7. **Check names without values:** `npx wrangler secret list -c <config>`.
8. **Watch the result in the logs:** `npx wrangler tail <worker> --format json`. The Workers log only phase names and fixed causes (D9).

### Generate an EVM key

Run from the repository root (it uses the `viem` package that the repo already installs). This is not a repo script.

```powershell
$env:NEW_KEY = node --input-type=module -e "import { generatePrivateKey } from 'viem/accounts'; process.stdout.write(generatePrivateKey())"
node --input-type=module -e "import { privateKeyToAccount } from 'viem/accounts'; console.log(privateKeyToAccount(process.env.NEW_KEY).address)"
```

The second command prints the public address only. Record it. A key must not equal the owner address, and the signer and relayer hosts refuse to start if it does. Keep `NEW_KEY` out of any file.

### Generate a service token

A token must be 32 to 256 characters of letters, digits, `-` or `_` (`web/cloudflare/payment-worker-auth.mjs`). The comparison is an exact match, so trailing whitespace makes every call fail with 401.

```powershell
$bytes = New-Object byte[] 48
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$env:NEW_TOKEN = [Convert]::ToBase64String($bytes).Replace('+','-').Replace('/','_').TrimEnd('=')
```

This gives a 64-character token.

### Put a secret

Use the prompt, because `|` in Windows PowerShell 5.1 appends a line break that the stored value may keep:

```powershell
Set-Clipboard -Value $env:NEW_TOKEN      # or NEW_KEY
npx wrangler secret put <NAME> -c <config>   # paste at the prompt
Set-Clipboard -Value " "                  # clear the clipboard
```

`docs/phase2/rollout.md` records that the staging provisioning script sends values to Wrangler over stdin. That route also works, but a service token with a trailing line break fails the exact-match check. After any `secret put` of a token, confirm with a real call (see each section's Verify step), not just `secret list`.

When finished:

```powershell
Remove-Item Env:NEW_KEY, Env:NEW_TOKEN -ErrorAction SilentlyContinue
```

## 3. Order for a full rotation

Use this order after a Cloudflare token leak or any event that exposes every Worker secret (`incident-runbook.md`, section 12). For a single secret, go straight to its section.

| Step | Action | Why this order |
| --- | --- | --- |
| 1 | Set the stop switch. | Stops new payment work while keys change. Cancellation still runs. |
| 2 | Rotate Cloudflare tokens (section 12). | The old token could undo everything below. |
| 3 | Check Worker versions and `secret list` against the change log. Redeploy known-good code if needed. | Rotating secrets onto tampered code leaks the new secrets. |
| 4 | Rotate service tokens (section 10). | Cheap, and closes the app to Worker path. |
| 5 | Rotate the Groq key (section 11). | Independent. It does not need the stop switch. |
| 6 | Rotate the relayer key (section 6). | Wait first until no operation is unconfirmed. |
| 7 | Rotate the legacy agent key (section 7). | Needs the owner wallet. |
| 8 | Rotate the issuer key (section 5). | Needs the admin key holder. Do it last among the Worker keys so that enrollment is unavailable for the shortest time. |
| 9 | Verify (each section), then clear the stop switch. | |

## 4. Registry admin key: rotation is impossible

`IdentityAttestationRegistry.admin` is set in the constructor and declared `immutable`. No function changes it (`contracts/src/IdentityAttestationRegistry.sol`). `setPassportRegistry`, `rotateIssuer`, `quarantineEpoch` and the admin path of `revokeClaim` check `msg.sender == admin`.

**What this means**

- You cannot replace the admin key, add a second admin, or recover from its loss on the same registry.
- If the key is lost: the issuer can never be rotated again and an epoch can never be quarantined. If the issuer key is later compromised on that set, there is no on-chain containment.
- If the key is stolen: the thief keeps its powers (rotate issuer, quarantine epochs) on that set for good. They cannot touch vaults or funds.
- The only remedy for either case is a new registry set and a tenant migration. Steps are in `incident-runbook.md`, sections 5a and 5b, using `web/scripts/deploy-registry-set.mjs`.

**What you can do**

- Move custody of the same key (for example to a new offline store) without changing it. D6 requires that it stay off the machines that run the app and never go into Cloudflare secrets, `.env` files or the repository.
- Keep it for the admin calls only: `setPassportRegistry`, `rotateIssuer`, `quarantineEpoch`.
- Set it as `ADMIN_KEY` for a single command and remove it afterward:

  ```powershell
  $env:ADMIN_KEY = "0x..."
  node web/scripts/register-issuer.mjs ...
  Remove-Item Env:ADMIN_KEY
  ```

- **Recommendation:** keep at least one encrypted offline backup in a second place. D6 says nothing about backups, and a lost key costs a full migration.
- **Recommendation:** before every registry set is approved, check that `admin()` on chain equals the recorded admin address (D6 requires this check).

`docs/phase0/05-admin-multisig.md` holds the dropped 2-of-3 Safe design, which would have allowed the signers to change. It is a record only, not the current design.

## 5. Issuer key

**Where:** `GUARDIAN_ISSUER_PRIVATE_KEY` on the identity Worker (`guardian-phase3-identity`). Code: `web/server/identity/claim-signer.mjs`. The Worker signs only when the key's address equals `issuers(issuerId).signer` on the registry set the tenant's vault uses; otherwise it refuses ("Configured attester does not match the current authorized issuer").

**What rotation does on chain.** `rotateIssuer(issuerId, newSigner)` adds 1 to the epoch and sets the signer. After that block:

- Claims signed for the old epoch fail `consumeClaim` (`claim.epoch != issuer.epoch`). A claim lives at most one hour, so nothing valid is lost.
- Existing mandates keep working. Each mandate stores the epoch it was enrolled under, and the vault checks only that epoch's quarantine flag.
- You do not need `quarantineEpoch` for a planned rotation. Use it only after a compromise (`incident-runbook.md`, section 4). A quarantine is global for that epoch and cannot be undone.

**Constraint: every registry set that uses this issuer ID needs its own `rotateIssuer`.** `docs/phase2/rollout.md` records that one issuer key serves registry set-1 and the legacy registries. The identity Worker signs against whichever registry the tenant's vault uses, so a set you do not rotate will refuse claims.

- `web/scripts/register-issuer.mjs` rotates sets listed in the platform manifest, with the admin key.
- The legacy registries are administered by the live owner wallet. **Not in the repo:** a script for that. Rotate them from that wallet by a direct `rotateIssuer` call and record the transaction.

**Steps** (admin key holder with an operator; about one block time plus one secret deployment of downtime for enrollment)

1. Generate a new key and record its address (section 2). It must differ from the admin address and from every owner wallet. The script refuses an issuer equal to the admin.
2. Check the issuer ID. The script's default is `keccak256("Guardian Phase 1 testnet attester")`, and the Worker uses `GUARDIAN_ISSUER_ID` or the same default. If your public config sets `GUARDIAN_ISSUER_ID`, pass `--issuer-id` with the same value.
3. Dry run on the registry set:

   ```powershell
   $env:ADMIN_KEY = "0x..."   # the dedicated admin key, only for these commands
   node web/scripts/register-issuer.mjs --platform deployments/platform-live-me.json --set set-1 --issuer 0xNEWISSUER --rpc https://beta-hub-8545.explorer-testnet.me
   ```

   The output shows `currentSigner`, `currentEpoch` and `newSigner`. The script exits with an error if `ADMIN_KEY` is not the on-chain `admin()`.
4. Tell enrollees that enrollment pauses for a minute. **Recommendation.** No switch pauses enrollment. Claims just fail during the gap.
5. Send the rotation, then immediately set the secret:

   ```powershell
   node web/scripts/register-issuer.mjs --platform deployments/platform-live-me.json --set set-1 --issuer 0xNEWISSUER --rpc https://beta-hub-8545.explorer-testnet.me --send
   Remove-Item Env:ADMIN_KEY
   Set-Clipboard -Value $env:NEW_KEY
   npx wrangler secret put GUARDIAN_ISSUER_PRIVATE_KEY -c web/cloudflare/identity-wrangler.jsonc
   Set-Clipboard -Value " "
   ```

   Do the same direct rotation for the legacy registries from the owner wallet.
6. If production still signs claims in the app (rollout step 4 not done), also replace the key there: `npx wrangler secret put GUARDIAN_ISSUER_PRIVATE_KEY -c web/wrangler.jsonc`. Once step 4 is done, the app must hold no issuer key:

   ```powershell
   npx wrangler secret list -c web/wrangler.jsonc
   ```

7. Destroy the old key and any copy.

**Verify**

- Run the dry-run command again with the new address. Expect `Already registered. Nothing to do.`
- `issuers(issuerId)` on each rotated registry returns the new signer and the old epoch + 1.
- Enroll an agent on a test vault through the owner console. The claim comes from the identity Worker and `consumeClaim` accepts it.
- `npx wrangler secret list -c web/cloudflare/identity-wrangler.jsonc` lists the key. The same command for the app shows no `GUARDIAN_ISSUER_PRIVATE_KEY` once rollout step 4 is done.

**If the on-chain step succeeds and the secret put fails:** enrollment stays down until the secret is set. Retry the `secret put`. Do not roll the chain back, because a second `rotateIssuer` would only raise the epoch again.

## 6. Relayer key

**Where:** `GUARDIAN_RELAYER_PRIVATE_KEY` on the relayer Worker. The key has no owner or policy power. It only pays gas and orders transactions in one nonce lane (`payment_relayer_state`, keyed by relayer address).

**Why order matters**

- An operation signed by the old key stays in the old address's lane. `reserveRelayerNonce` and `cancelStuckRelays` both filter on the current `relayer_address`, so the cron will not cancel an old-address operation after the key changes.
- If `GUARDIAN_EXPECTED_RELAYER_ADDRESS` is set on the Worker (the committed arena configs set it; the owner release script does not appear to), the relayer refuses to run with a key that derives another address. Update that variable at the same time.
- The relayer needs at least `gas limit x max fee` in its balance to relay (3,000,000,000 wei with D4 values, section 6b of the incident runbook). Fund the new address before it takes traffic.

**Steps**

1. Set the stop switch.
2. Wait until nothing is unconfirmed. This query must return no rows (the cron cancels anything past its deadline plus 120 seconds, so expect up to about 12 minutes):

   ```powershell
   npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --command "SELECT operation_id, status, relayer_address, relayer_nonce FROM payment_operations WHERE signed_raw_tx IS NOT NULL AND status NOT IN ('confirmed-executed','confirmed-denied','reverted','cancelled')"
   ```

   Leave any `replaced` row to the incident procedure. Do not rotate while one exists unless you have decided how to handle it.
3. Generate a key and record its address (section 2). Fund that address with test MEC from another wallet. Check its balance with the RPC call in `incident-runbook.md`, section 3.
4. If `GUARDIAN_EXPECTED_RELAYER_ADDRESS` is set, change it to the new address in the public config and redeploy the relayer through the isolated stage. Otherwise skip.
5. Put the secret:

   ```powershell
   npx wrangler secret put GUARDIAN_RELAYER_PRIVATE_KEY -c web/cloudflare/payment-relayer-wrangler.jsonc
   ```

6. Clear the stop switch after verification. Sweep the old address's remaining balance to the new one only if you still hold the old key. **Recommendation.**

**Verify**

- `npx wrangler secret list -c web/cloudflare/payment-relayer-wrangler.jsonc` shows the name.
- On the legacy vault, run one test-amount payment. The operation reaches `confirmed-executed` and its `relayer_address` equals the new address.
- On production, the cron still runs (relayer logs show no `Stuck relay check failed`).
- Staging has its own relayer key (`0x6Fe03ad3Bc367c44B67514E137054798b1161a91` per `docs/phase2/rollout.md`) and does not run payments today. Rotating it needs no stop switch.

## 7. Hosted legacy agent key

**Where:** `GUARDIAN_AGENT_PRIVATE_KEY` on the signer Worker. It signs for the legacy vault only. The Worker refuses any other vault ("The hosted signer serves only the legacy vault", `web/server/payments/cloudflare-signer.mjs`), so tenants are not affected by this key. D2 keeps it until the first-tenant migration in `docs/phase0/06-first-tenant-migration.md`.

**Why a mandate change is part of it.** The signer signs only when its key's address equals the on-chain mandate signer for the selected agent. A new key without a new mandate cannot sign, and a new mandate without the new key has no signer. The owner wallet enrolls the new mandate. `enroll` with `replacesAgentId` revokes the old mandate in the same transaction. Enrollment needs the vault to be unfrozen (`AgentPassportRegistry.enroll` rejects a frozen vault).

**Steps (planned rotation)**

1. Set the stop switch and wait until the legacy vault has no unconfirmed operation (query in section 6).
2. Generate a new key and record its address.
3. Put the secret on the signer Worker:

   ```powershell
   npx wrangler secret put GUARDIAN_AGENT_PRIVATE_KEY -c web/cloudflare/payment-signer-wrangler.jsonc
   ```

   The signer now cannot sign until the mandate matches.
4. In the owner console, signed in as the legacy owner, enroll the new signer address as a replacement for the active agent, then activate it. This uses `/api/owner/claims`, `/api/owner/enrollments` and `/api/owner/enrollments/activate`. The claim comes from the identity Worker.
5. Keep the public config in line. `GUARDIAN_AGENT_SIGNER_ADDRESS` and `GUARDIAN_AGENT_ID` are public config values that the release script copies (`scripts/prepare-cloudflare-release.mjs`). The signer reads the selected agent from `guardian_owner_settings` first and falls back to `GUARDIAN_AGENT_ID`. `docs/phase3/README.md` records an earlier drift of exactly this value (the config said 2, agent 3 was active). Update them and redeploy on the next release.
6. Destroy the old key.

**Compromised key.** Freeze the vault first (owner wallet), then revoke the mandate (revoke works while frozen), then put the new key, unfreeze, and enroll the new mandate. Steps 3 to 5 as above. See `incident-runbook.md`, section 8.

**Verify**

- `GET /api/verify/vaults/{legacy vault}/mandates` shows one active mandate with the new signer and the old mandate revoked.
- One test-amount payment on the legacy vault is signed, relayed and `confirmed-executed`.
- A request signed by the old key is denied `MANDATE_REVOKED`.

## 8. Tenant agent keys (user-held)

Guardian holds no tenant agent key (D2). The key is the tenant's. A tenant rotates it with its owner wallet. The operator cannot rotate, revoke or recover it.

**Planned rotation (tenant)**

1. Generate the new agent signer on the tenant's own system.
2. In the owner console, enroll the new signer address as the replacement for the active agent, with a mandate expiry. The enrollment passes `replacesAgentId`, so the old mandate is revoked in the same transaction. Replacement needs the vault unfrozen and a fresh ME ID claim (valid for one hour).
3. Activate the new agent in the console. Preparation and signature submission require the selected agent to be the vault's only active mandate.
4. Update the agent's own signing configuration to use the new key. Intents signed with the old key are denied `MANDATE_REVOKED` once the replace transaction is mined.

**Compromised agent key (tenant, quickly)**

1. Freeze the vault (`setFrozen(true)`).
2. Revoke the mandate (`revoke`, works while frozen). Revocation is permanent.
3. Unfreeze, then enroll a new signer.

Order matters: enrollment is rejected while frozen, and a replacement transaction can be front-run by a payment signed with the stolen key. Freezing first stops that.

**Expiry as rotation.** Every mandate has an expiry (`mandateExpiry`). **Recommendation:** ask beta participants to enroll with short expiries so the key is replaced on a schedule.

**Verify:** `GET /api/verify/vaults/{vault}/mandates` shows exactly one active mandate with the new signer, and the old one revoked. A test intent from the old key is denied.

**Direct enrollments outside the app** can add another active mandate. The app then returns `409` until the extra one is revoked (`incident-runbook.md`, section 9).

## 9. Vault owner key: rotation is impossible

`GuardianVault.owner` is `immutable`, set in the constructor. The factory sets it to `msg.sender` and takes no owner parameter (D1). No function transfers ownership.

**What this means**

- A tenant cannot move a vault to a new wallet, and Guardian cannot move it for them.
- If the owner key is lost, the tenant cannot freeze, revoke, change caps or recover. The funds stay in the vault and agent payments under existing policy stay possible until the mandate expires or the vault's balance runs out.
- If the owner key is stolen, the thief controls the vault and can `recover` all funds. No on-chain remedy exists.

**What the tenant can do** (only while they still control the old key)

1. From the new wallet, create a new vault through the factory (`createVault`).
2. From the old wallet, `recover` the funds to the new wallet. This works while the old vault is frozen.
3. Re-enroll an agent on the new vault, set caps, re-approve payees, fund it.

For the legacy vault, the same pattern is the "Upgrade the testnet vault" procedure in `docs/phase03-release-runbook.md`. The platform's vault list is built from `VaultCreated` events, so the new vault appears under the new wallet on its own.

## 10. Service tokens

Each private Worker accepts calls only from a caller that sends `Authorization: Bearer <token>`. The Worker compares it with its own secret (`authorizedPaymentWorkerRequest`). The code holds one token per pair and has no overlap mode.

| Path | Private Worker secret | App secret |
| --- | --- | --- |
| App to identity | `GUARDIAN_IDENTITY_SERVICE_TOKEN` on `guardian-phase3-identity` | `GUARDIAN_IDENTITY_SERVICE_TOKEN` |
| App to signer | `GUARDIAN_SIGNER_SERVICE_TOKEN` on `guardian-payment-signer` | `GUARDIAN_SIGNER_SERVICE_TOKEN` |
| App to relayer | `GUARDIAN_RELAYER_SERVICE_TOKEN` on `guardian-payment-relayer` | `GUARDIAN_RELAYER_SERVICE_TOKEN` |
| App to jobs | `GUARDIAN_JOBS_SERVICE_TOKEN` on `guardian-payment-jobs` | `GUARDIAN_JOBS_SERVICE_TOKEN` |

The app is `guardian-verifier` (`web/wrangler.jsonc`). The arena uses its own pairs (section 14). Each pair needs its own independent value. Do not reuse one token for two pairs.

**Downtime.** The two sides cannot change at the same instant, so there is a short window between the two `secret put` commands in which the app gets 401 from that Worker. Keep it to seconds by preparing both commands first.

- Signer and relayer tokens: set the stop switch first. In-flight work then stops cleanly.
- Identity token: enrollment and lookups fail during the window.
- Jobs token: model proposals fail during the window. Payments are unaffected.

**Steps (per pair)**

1. Generate a token (section 2).
2. Put it on the private Worker, then on the app, back to back:

   ```powershell
   Set-Clipboard -Value $env:NEW_TOKEN
   npx wrangler secret put GUARDIAN_SIGNER_SERVICE_TOKEN -c web/cloudflare/payment-signer-wrangler.jsonc
   npx wrangler secret put GUARDIAN_SIGNER_SERVICE_TOKEN -c web/wrangler.jsonc
   Set-Clipboard -Value " "
   Remove-Item Env:NEW_TOKEN
   ```

   Replace the name and the first config for the other pairs: identity uses `web/cloudflare/identity-wrangler.jsonc`, relayer `web/cloudflare/payment-relayer-wrangler.jsonc`, jobs `web/cloudflare/payment-jobs-wrangler.jsonc`.
3. Clear the stop switch after the check below.

**Verify**

- `npx wrangler tail guardian-verifier --format json` while a user action runs shows no 401 from the rotated path.
- Identity: a test wallet completes the ME ID check in the owner console.
- Jobs: a model proposal job completes (needs `GROQ_API_KEY`; staging has none).
- Signer and relayer: a test-amount payment on the legacy vault reaches `confirmed-executed`.
- If every call fails with 401, the stored value likely has trailing whitespace. Put both sides again using the interactive prompt.

**Roll back:** put the old token back on both sides, if you still hold it.

## 11. Groq key

**Where:** `GROQ_API_KEY` on the jobs Worker only (`docs/cloudflare-staging.md`, Hosted model jobs; `web/cloudflare/payment-jobs-worker.mjs`). Staging's jobs Worker has no Groq key.

Invoice text goes to Groq. The jobs store keeps only `input_hash`, not the text (`docs/phase0/03-tenant-data-model.md`).

**Steps**

1. Create a new key in the Groq console. Keep the old one active.
2. `npx wrangler secret put GROQ_API_KEY -c web/cloudflare/payment-jobs-wrangler.jsonc`
3. Verify with a model proposal job in the owner console on a synthetic invoice.
4. Revoke the old key in the Groq console.

No stop switch is needed. A failed proposal costs only a retry, and the payment request that follows is separate. A proposal never gets signing authority.

**Verify:** `secret list` shows the name; a job completes; the Groq console shows traffic on the new key.

## 12. Cloudflare API and D1 tokens

**Where:** the operator's environment (`CLOUDFLARE_API_TOKEN`, or a Wrangler login). Never in the repository (decision 8 in the plan). D1 has two permission groups, **D1 Read** and **D1 Edit**, and both cover the whole account (D8). Staging and production share one account today (deviation in D8 and `docs/phase2/rollout.md`), so a token for one is a token for both.

**Steps**

1. In the Cloudflare dashboard (My Profile, API Tokens), create the replacement. **Recommendation:** D1 Read for routine inspection, and a D1 Edit token only for a named change window (D8), plus whatever Worker-deploy permission your release process needs. Record creation and revocation times in the change log (D8).
2. Set it for the shell session only:

   ```powershell
   $env:CLOUDFLARE_API_TOKEN = "<new token>"
   npx wrangler whoami
   ```

3. Delete the old token in the dashboard. Remove it from any password manager entry, script or terminal profile.
4. `npx wrangler logout`, then log in again, on any machine that held an older OAuth login.

**Verify:** `npx wrangler whoami` works with the new token and fails with the old one; a read-only D1 command succeeds (`SELECT payments_paused FROM platform_control`); the audit log shows the revocation.

**If a token leaked:** rotating it is not enough. See `incident-runbook.md`, section 12, and then the full order in section 3 above.

## 13. Turnstile secret

**Where:** `TURNSTILE_SECRET` on the app (`web/server/arena/cloudflare.mjs`). Only the arena sign-up path uses it. The tenant owner console does not. The public site key `NEXT_PUBLIC_TURNSTILE_SITE_KEY` and `GUARDIAN_ARENA_TURNSTILE_HOSTNAMES` are public variables in `web/wrangler.jsonc`.

**Naming mismatch.** `docs/cloudflare-staging.md` calls the secret `TURNSTILE_SECRET`, but the code reads `TURNSTILE_SECRET`. Run `npx wrangler secret list -c web/wrangler.jsonc` and rotate whichever name exists. If both exist, the code uses `TURNSTILE_SECRET`.

**Steps**

1. In the Cloudflare dashboard, open the Turnstile widget and rotate its secret key. **Confirm** whether the old secret stays valid for a grace period or is invalidated at once. Choose the behavior that fits.
2. `npx wrangler secret put TURNSTILE_SECRET -c web/wrangler.jsonc`
3. Verify from a browser: the arena page's Turnstile check completes (the arena route validates success, action and hostname before creating a session).

Rotating the secret does not change the site key, so no rebuild is needed.

## 14. Arena secrets (separate deployment)

The Phase 05 arena stays isolated from tenant deployments (T14). Its secrets rotate independently, and none may be shared with an owner or tenant path.

| Secret | Where | Notes |
| --- | --- | --- |
| `GUARDIAN_ARENA_SERVICE_TOKEN` | App and the jobs Worker (`guardian-payment-jobs`) | Pair, as in section 10 |
| `GUARDIAN_ARENA_SIGNER_SERVICE_TOKEN` | App | The arena signer Worker stores the matching value as `GUARDIAN_SIGNER_SERVICE_TOKEN` |
| `GUARDIAN_ARENA_RELAYER_SERVICE_TOKEN` | App | The arena relayer Worker stores the matching value as `GUARDIAN_RELAYER_SERVICE_TOKEN` |
| `GUARDIAN_AGENT_PRIVATE_KEY` | `guardian-arena-payment-signer` | Arena-only key. Not the owner payment key. |
| `GUARDIAN_RELAYER_PRIVATE_KEY` | `guardian-arena-payment-relayer` | Arena-only key |
| `GUARDIAN_ARENA_ISSUER_PRIVATE_KEY` | App (per `web/server/arena`) | Rotating needs an `rotateIssuer` on the arena's identity registry by its admin |
| `GUARDIAN_ARENA_OPERATOR_TOKEN` | App | Authenticates the arena operator endpoints |
| `GUARDIAN_ARENA_OWNER_RELEASE_TOKEN` | App | Owner approval for live release |
| `GUARDIAN_ARENA_IP_HASH_SALT` | App | Rotating it resets per-IP quotas, because stored hashes no longer match |

Arena Worker configs are `web/cloudflare/arena-payment-signer-wrangler.jsonc`, `arena-payment-relayer-wrangler.jsonc` and `arena-reconciler-wrangler.jsonc`. Keep `GUARDIAN_ARENA_LIVE_RELEASE_ENABLED=false` while rotating. The arena relayer is held by the platform stop switch as well, since it runs the same relay code on the same database.

## 15. Local role tokens (operator machine)

These cover local runs, not the hosted deployment (`docs/phase03-release-runbook.md`). They matter if an operator machine is exposed.

| Value | File | Notes |
| --- | --- | --- |
| `GUARDIAN_D1_IDENTITY_TOKEN`, `GUARDIAN_D1_JOBS_TOKEN`, `GUARDIAN_D1_OPERATOR_TOKEN` | `.guardian/d1.env` and the role files | Three distinct values of at least 32 characters. Give each process only its own database's token. |
| `GUARDIAN_SIGNER_AUTH_TOKEN`, `GUARDIAN_RELAYER_AUTH_TOKEN`, `GUARDIAN_JOBS_AUTH_TOKEN`, `GUARDIAN_IDENTITY_AUTH_TOKEN` | The web `.env` and the matching `.guardian/*.env` role file | 32 to 256 characters of letters, digits, `-`, `_` |
| Local role keys (`GUARDIAN_AGENT_PRIVATE_KEY`, `GUARDIAN_RELAYER_PRIVATE_KEY`, `GUARDIAN_ISSUER_PRIVATE_KEY`) | `.guardian/signer.env`, `relayer.env`, `identity.env` | The web process must not receive them. The identity role alone may hold the issuer key. |

Each role rotates on its own: change the value in both files, then restart that role (`npm.cmd run guardian:d1`, `guardian:signer`, `guardian:relayer`, `guardian:jobs`, `guardian:identity`). Check `http://127.0.0.1:4311/health`, `4312` and `4313`. Local D1 and Worker state never connects to remote D1. The operator database holds generated test role keys, so keep it out of backups and evidence (T15).

## 16. After any rotation

1. Confirm the old value is destroyed or revoked.
2. Confirm no secret appears in the repository, the change log or the shell history (`Get-History | Select-String <fragment>` is a quick check; clear the session history if needed).
3. Record: what, when, who, the verification result, and the new public address where one exists.
4. Update the public config when an address or an ID changed (relayer address, agent signer address, agent ID), and keep `evidence/` records consistent with it.
5. Add the new address to the beta's key table so reviewers can match it with on-chain data.

## 17. What this runbook could not determine from the repo

- Who holds each key and where the offline copies are. D6 only says where the admin key must not be.
- A script for rotating the legacy registries' issuer, and for legacy admin actions in general.
- Whether the owner release config sets `GUARDIAN_EXPECTED_RELAYER_ADDRESS` in production. The release script's public value list does not include it.
- Whether the retention Worker needs any secret beyond its D1 binding (its config names none).
- How the staging provisioning script `.guardian/provision-staging-secrets.mjs` handles rotation. It sits outside the repository and was not read.
