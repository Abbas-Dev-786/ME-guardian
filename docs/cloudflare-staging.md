# Isolated Cloudflare build

Run `node scripts/cloudflare-stage.mjs` from the repository root. The command makes a new temporary copy of Git-tracked and non-ignored application sources, installs dependencies there using the lockfile with lifecycle scripts disabled, and runs OpenNext from that copy. It requires network access to the npm registry and does not deploy. The build receives a restricted environment and no `.env` files, local databases, credentials, or generated build directories are copied. OpenNext's generated environment module is required to contain only empty exports; failure of this check fails the command.

Do not run OpenNext against the working tree: OpenNext embeds the contents of application and monorepo `.env` files into its output. Configure production values and secrets through Cloudflare bindings, not build environment files. Do not place private values in tracked source code or Wrangler `vars`; the staging check cannot detect every possible embedded secret. Generated outputs are temporary local files; clean up the printed staging directory when no longer needed.

Only treat a build as eligible for deployment if this command completed successfully, and use its printed staged output without rebuilding against the working tree. A deployment must separately validate that the Cloudflare configuration and runtime bindings are correct. Never copy a failed or unverified build to Cloudflare. This script does not enforce that other deployment tools follow this workflow.

## Payment recovery

The relayer permits only one unconfirmed signed transaction at a time. Poll the previous payment until its canonical receipt is confirmed before starting the next one. If a broadcast is uncertain or dropped, retry the original operation to rebroadcast the same signed transaction. An operation marked `replaced` blocks later payments pending operator investigation; do not clear its state or reuse the nonce without verifying the canonical chain. This conservative behavior can interrupt payment processing, but prevents silently queueing later transactions behind an unknown nonce.

The application and its private services require separate, matching Cloudflare secrets for each service binding. The agent and relayer private keys belong only in their respective private workers; the issuer key belongs in the application as a Cloudflare secret. Never put these values in a Wrangler `vars` block, a build file, or this document. Before release, inspect all existing Worker routes and preview settings, verify each private Worker has no public route, and back up the existing D1 database before applying migrations.

Prepare public settings with `node scripts/prepare-cloudflare-public-config.mjs` and, after the isolated build completes, run `node --env-file-if-exists=.env scripts/prepare-cloudflare-release.mjs <stage-directory>`. The second command copies only verified public deployment values and the configured numeric payment limits into the staged Wrangler configurations. It does not provision secrets or deploy. The application needs the issuer key plus four independently generated service tokens; each private Worker needs its own matching token, and the signer and relayer additionally need their own respective private keys. Review the staged configurations, D1 migration and backups, secret destinations, Worker routes, and release order before authorizing any remote changes.

## Hosted model jobs

The private `guardian-payment-jobs` Worker (`web/cloudflare/payment-jobs-wrangler.jsonc`) runs model proposals for the owner console. The app reaches it only through its `GUARDIAN_JOBS` service binding; the Worker has no public route. It stores jobs in the shared D1 database, so apply migration `0005_payment_jobs.sql` before deploying it.

| Worker | Secret | Purpose |
|---|---|---|
| `guardian-payment-jobs` | `GROQ_API_KEY` | Groq key for the qualified model. Only this Worker holds it. |
| `guardian-payment-jobs` | `GUARDIAN_JOBS_SERVICE_TOKEN` | Accepts calls from the app. |
| `guardian-verifier` | `GUARDIAN_JOBS_SERVICE_TOKEN` | The same value, sent by the app to the jobs Worker. |

The release script sets the Worker's public values: chain ID, expected owner, deployment manifest, and `GUARDIAN_MODEL_ID` taken from `evidence/model/groq-qualification.json`. The Worker needs no RPC, so proposals stay available during a chain RPC outage; the payment request that follows still needs the RPC. Deploy the jobs Worker before the app, because the app's service binding names it.
