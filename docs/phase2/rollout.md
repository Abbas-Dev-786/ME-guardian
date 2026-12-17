# Phase 2 rollout on Cloudflare (chain 400)

These steps need your Cloudflare accounts and keys. Run them in order. Each step says how to check it.

## Progress

| Step | State |
| --- | --- |
| 1. Register the issuer | Done 2026-12-16: the existing claim issuer `0xD37183Af82A1F6b216e49bA9d325a638ec4AE5e0` is registered on set-1 (`rotateIssuer`, tx `0xf7ebee0a8190ce22bafbd341df83fb11220f178021eff9770d2a3017657c238c`). One issuer key now serves set-1 and the legacy registries. |
| 2. Migrations 0013 to 0017 | Done 2026-12-16 on production `guardian-identity`. Time Travel bookmark before the change: `000002cf-00000000-00005143-dfcbc0718c3b4e33877d64b26953e273`. The deployed production code ignores the new tables and columns. |
| 3. Backfill | Done 2026-12-16 on production: 2 of 2 operations now carry chain 400 and the legacy vault. |
| 4. Move the issuer key | Staging: done (the key is only on `guardian-identity-staging`). Production: done 2026-12-17; the key is only on `guardian-phase3-identity` and was deleted from the app. |
| 5. Release | Staging: done (below). Production: done 2026-12-17 with migrations 0018 to 0022 and the `guardian-ops` Worker; see `docs/phase4/README.md` § Production. |
| 6. Two-owner check | Staging: see `evidence/phase2/staging-two-owner.json`. |

## Staging deployment

Staging runs in the same Cloudflare account as production (`cc26d2b5…`), under separate
names. This departs from decision D8, which asks for separate accounts; no second
account exists yet. No staging resource can reach a production one:
`scripts/prepare-cloudflare-staging.mjs` renames every Worker and database and refuses
to write a config that still names a production Worker or database ID.

| Resource | Staging name |
| --- | --- |
| App | `guardian-verifier-staging` (`https://guardian-verifier-staging.abbasbhp787.workers.dev`) |
| Identity Worker | `guardian-identity-staging` (holds the issuer key) |
| Signer, relayer, jobs | `guardian-payment-signer-staging`, `guardian-payment-relayer-staging`, `guardian-payment-jobs-staging` |
| D1 | `guardian-identity-staging` (`975f47c8-6bfb-4607-a027-5673ed472371`), `guardian-jobs-staging` (`b015f52d-45d2-4d08-b05a-68f3c010e8c3`) |

Staging differences:

- The arena is not deployed on staging.
- The staging signer and relayer use new, unfunded keys (agent `0xc5B37D458b2AE9236c9E1d2CaC94Ea3B7DC2014d`,
  relayer `0x6Fe03ad3Bc367c44B67514E137054798b1161a91`). Staging cannot spend production gas or
  collide with the production relayer's nonces. On 2026-12-17 the staging relayer was
  funded with 0.002 test MEC for the live two-tenant run, so staging payments now run.
- The jobs Worker has no Groq key, so invoice extraction is unavailable on staging.
- Staging secrets are created by `.guardian/provision-staging-secrets.mjs` (outside the
  repository). Values go to Wrangler over stdin and are kept in `.guardian/staging-secrets.json`.

Redeploy staging:

```
node scripts/cloudflare-stage.mjs
$env:GUARDIAN_PUBLIC_CONFIG_PATH=".guardian/cloudflare-public-config-staging.json"
$env:GUARDIAN_PAYMENT_MAX_BASE_UNITS="1000000000000"; $env:GUARDIAN_RELAYER_GAS_LIMIT="300000"; $env:GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY="10"
node scripts/prepare-cloudflare-release.mjs <stage>
node scripts/prepare-cloudflare-staging.mjs <stage> 975f47c8-6bfb-4607-a027-5673ed472371 b015f52d-45d2-4d08-b05a-68f3c010e8c3
cd <stage>; npx wrangler deploy -c <each staged config>
```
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
