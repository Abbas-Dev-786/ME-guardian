# Phase 2 rollout on Cloudflare (chain 400)

These steps need your Cloudflare accounts and keys. Run them in order. Each step says how to check it.

## Progress

| Step | State |
| --- | --- |
| 1. Register the issuer | Not run: `ADMIN_KEY` was not visible to the agent's shell. |
| 2. Migrations 0013 to 0017 | Done 2026-12-16 on `guardian-identity` (account `cc26d2b5…`, the only account; it serves production). Time Travel bookmark before the change: `000002cf-00000000-00005143-dfcbc0718c3b4e33877d64b26953e273`. |
| 3. Backfill | Done 2026-12-16: 2 of 2 operations now carry chain 400 and the legacy vault; 0 rows without a vault. |
| 4. Move the issuer key | Not run. Moving it before step 5 would break enrollment on the deployed app, which still signs claims itself. |
| 5. Release | Not run. |
| 6. Two-owner check | Not run. It needs two ME ID-associated wallets signing in the browser. |

## 1. Register the issuer on registry set-1

Only the registry admin (`0x413f530F6f5b4c0cB10f460F2Cb2D71dea5CEac8`, decision D6)
can do this. Use the issuer signer address that the identity Worker will hold.

```
$env:ADMIN_KEY="0x…"   # the dedicated admin key, only for this command
node web/scripts/register-issuer.mjs --platform deployments/platform-live-me.json --set set-1 --issuer 0xISSUER --rpc https://beta-hub-8545.explorer-testnet.me
node web/scripts/register-issuer.mjs --platform deployments/platform-live-me.json --set set-1 --issuer 0xISSUER --rpc https://beta-hub-8545.explorer-testnet.me --send
Remove-Item Env:ADMIN_KEY
```

The first command is a dry run. The script refuses a key that is not the
registry admin, and an issuer that equals the admin. Check: the last line reads
`Registered in 0x…`, and a second run prints `Already registered`.

The legacy registries keep their own issuer; nothing changes there.

## 2. Apply migrations 0013 to 0017 to the identity database

With a short-lived D1 Edit token (D8):

```
npx wrangler d1 migrations apply guardian-identity --remote -c web/wrangler.jsonc
```

All five migrations only add tables, columns and indexes. Check:
`npx wrangler d1 execute guardian-identity --remote --command "SELECT name FROM d1_migrations ORDER BY id"`.

## 3. Backfill pre-Phase-2 payment operations

```
node web/scripts/backfill-operation-scope.mjs deployments/platform-live-me.json > backfill.sql
npx wrangler d1 execute guardian-identity --remote -c web/wrangler.jsonc --file backfill.sql
```

The statement only touches rows that have no vault and belong to the legacy owner,
so running it twice is safe. Check:
`SELECT count(*) FROM payment_operations WHERE vault_address IS NULL` returns 0.

## 4. Move the issuer key

1. Add it to the identity Worker:
   `npx wrangler secret put GUARDIAN_ISSUER_PRIVATE_KEY -c web/cloudflare/identity-wrangler.jsonc`
2. Remove it from the web app:
   `npx wrangler secret delete GUARDIAN_ISSUER_PRIVATE_KEY -c web/wrangler.jsonc`
3. Update your own provisioning script: `.guardian/phase03-provision-cloudflare.mjs` still
   puts the key on `web/wrangler.jsonc`. That file is outside the repository, so it was
   not changed.

Check: `npx wrangler secret list -c web/wrangler.jsonc` no longer lists the key, and
`npx wrangler secret list -c web/cloudflare/identity-wrangler.jsonc` does.

## 5. Release with the platform manifest

Add `GUARDIAN_PLATFORM_JSON` (the contents of `deployments/platform-live-me.json`) to
`.guardian/cloudflare-public-config.json`, then prepare the stage as before with
`scripts/prepare-cloudflare-release.mjs`. With that key present the script:

- drops `GUARDIAN_EXPECTED_OWNER` from the app, signer, relayer and jobs Workers;
- adds the platform manifest to the app and the Workers;
- gives the identity Worker the chain, RPC, platform and issuer ID it signs against.

The arena Workers keep `GUARDIAN_EXPECTED_OWNER` and stay pinned to their vault.

Optional relayer limits (defaults are the D4 values):
`GUARDIAN_RELAYER_TENANT_DAILY_WEI=30000000000` and
`GUARDIAN_RELAYER_GLOBAL_DAILY_WEI=1000000000000` on the relayer Worker.

## 6. Two-owner staging check (the Phase 2 exit)

1. Two test wallets each create a vault through the factory
   (`createVault` on `0x7614d96a7bEDa80d8F9700Bd43E7a79727c07701`, with the GuardianVault
   creation code from `contracts/out`).
2. Each signs in to the owner page. The Vault card shows only its own vault.
3. Each checks ME ID and enrolls an agent with its own signer address.
4. With wallet A's session, call `GET /api/owner/vault` with
   `x-guardian-vault: <B's vault>`. Expect `403`. Repeat the other way.
5. Look up each enrollment in the public verifier:
   `/api/verify/mandates/<id>?vault=<vault>` shows that vault's owner.
6. Record the results in `evidence/` as the cross-tenant negative cases.
