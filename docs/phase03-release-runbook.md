# Phase 03 Release Runbook

## Payment role processes

The web server must not receive the agent or relayer private key. Keep those keys only in `.guardian/signer.env` and `.guardian/relayer.env`; both files are ignored by Git. Each role process runs the same signer, relayer or jobs Worker code as the hosted deployment (`web/scripts/local-worker-host.mjs <role>`). The signer host reads only the agent key, and the relayer host reads only the gas account key; each host refuses to start if its key equals the owner address. Each host binds to `127.0.0.1` and checks its own bearer token. Tokens must be 32 to 256 characters of letters, digits, `-` or `_`. The root Next.js scripts load the repository `.env` before starting Next so server routes receive the configured profile and RPC settings.

All local state lives in the local D1 service, the only process that opens the local database (`npm.cmd run guardian:d1`, state under `.guardian/d1-state`). Put `GUARDIAN_D1_IDENTITY_TOKEN`, `GUARDIAN_D1_JOBS_TOKEN` and `GUARDIAN_D1_OPERATOR_TOKEN` (three distinct values of at least 32 characters) in `.guardian/d1.env`. Give each process only the token for its own database:

- `.env` (web app): `GUARDIAN_D1_IDENTITY_TOKEN`.
- `.guardian/signer.env` and `.guardian/relayer.env`: `GUARDIAN_D1_IDENTITY_TOKEN`.
- `.guardian/jobs.env`: `GUARDIAN_D1_JOBS_TOKEN` only.
- Operator gate scripts: `GUARDIAN_D1_IDENTITY_TOKEN` and `GUARDIAN_D1_OPERATOR_TOKEN`. Only these scripts may hold the operator token, because that database holds generated test role keys.

Set `GUARDIAN_D1_URL` in each file if the service does not use `http://127.0.0.1:4320`. The relayer host also requires `GUARDIAN_RELAYER_MAX_COST_WEI` and `GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI`; it will not start without both fee ceilings.

To move existing state from the old `.guardian/identity.sqlite`, start the D1 service on empty state and run `node --env-file=.guardian/d1.env web/scripts/import-legacy-sqlite.mjs`. The import rehearses against throwaway D1 first, refuses non-empty targets, and leaves the SQLite file untouched as the rollback copy. Add `--drop-invalid` only after reviewing which rows it reports as unusable.

Set `GUARDIAN_AGENT_SIGNER_ADDRESS` in the web environment to the public address of the agent signer key. Confirm it matches the signer worker before enrolling.

## Phase 04 model job worker

The model worker binds to loopback on port `4313`. Start it with
`npm.cmd run guardian:jobs`; put the same `GUARDIAN_JOBS_AUTH_TOKEN` in
`.guardian/jobs.env` and `.guardian/web-jobs.env`. The Next.js route reads only
the shared worker token from the latter when its process env does not contain
it. Put `GROQ_API_KEY` and
`GUARDIAN_MODEL_ID` only in `.guardian/jobs.env`. That file also needs the
worker's read-only chain configuration: `GUARDIAN_PROFILE`,
`EXPECTED_EVM_CHAIN_ID`, `EVM_RPC_URL`, `GUARDIAN_EXPECTED_OWNER`,
`GUARDIAN_ORIGIN`, `ME_ID_NETWORK`, and `ME_ID_LAYER`, plus
`GUARDIAN_D1_JOBS_TOKEN`. The jobs host reaches only the isolated jobs database,
as the hosted jobs Worker does; a job links to its payment operation by ID and
the owner route merges the payment status when it is read. Do not expose port
`4313` through an ingress or reverse proxy.

The owner console sends invoice text to the authenticated job route. The
worker stores an owner, chain, vault, and operation-ID scoped record before
calling Groq. Retrying the same operation ID with different input returns a
conflict. A completed model proposal only fills the owner form; the owner
reviews it and separately confirms the payment request through the existing
wallet-authenticated route.

The checked-in invoice generator reads `.guardian/demo-invoices.env` and
writes matching PDF and text files under `fixtures/demo/`:

```powershell
node scripts/generate-demo-invoices.mjs
```

The generated files are templates until every `[FILL ...]` field is replaced
with synthetic, team-approved values. The changed-address version varies only
the payout address. Regenerate and compare the PDFs with their text inputs
after filling the env file; do not use these templates as live qualification
fixtures before that review.

## Upgrade the testnet vault

The vault is immutable. The approval guard in the current source applies only to a newly deployed vault. Existing vaults retain their funds, payees, policies and mandates. The supplier approval routes require a deployment manifest containing the current vault build and its verified runtime hash. Historical reads and owner recovery can continue against an old manifest.

1. Build the contracts and export the browser ABI with `forge build --root contracts` and `node web/scripts/export-abi.mjs`.
2. Complete the appropriate local checks, then run `node --env-file-if-exists=.env web/scripts/deploy-core.mjs` with the live testnet profile and owner console. The owner reviews each deployment transaction. The script archives the old manifest and writes the new one after confirmation.
3. Confirm the new manifest, chain, vault and owner. The new vault starts with no deposits, payees, caps or enrolled agents. Re-enroll the agent and create fresh supplier proofs bound to the new vault. Set caps and fund the vault with the owner wallet.
4. Reconcile any pending operations for the old vault before migration. Use the old vault's owner recovery controls for remaining assets, and verify the recovery receipt before depositing into the new vault. Record both vault addresses and receipts.
5. Run and record the three Phase 03 payment scenarios and the wallet-free review against the new deployment.

Payee approval now binds the prior inactive payee version and an exclusive proof deadline in the transaction. An approval signed before a payee state change or mined at or after its deadline reverts.

Start these processes from the repository root, each in its own terminal, with the D1 service first:

```powershell
npm.cmd run guardian:d1
npm.cmd run guardian:signer
npm.cmd run guardian:relayer
npm.cmd run guardian:jobs
npm.cmd run build
npm.cmd start
```

For local iteration, use `npm.cmd run dev` instead of the production build and start commands. Run every process from the repository root.

The D1 service, signer and relayer print only their role and loopback port. They do not print keys or auth tokens. If a worker stops, restart that worker with the same role file. The web API fails closed; inspect the same operation record before creating a new operation ID.

Check worker readiness without including secrets:

```powershell
Invoke-RestMethod http://127.0.0.1:4311/health
Invoke-RestMethod http://127.0.0.1:4312/health
Invoke-RestMethod http://127.0.0.1:4313/health
```

For deployment, run the D1 service, signer, relayer, jobs host and Next.js app as separate supervised processes on the same private host. Do not expose worker ports through the reverse proxy, firewall, container ingress, or public service binding. Provide each role only its own environment file and rotate that role's token independently.

## Transaction recovery semantics

- The signer receives only an operation ID and owner address. It loads the exact persisted intent, verifies its digest, proposal binding, chain, prepared block, mandate signer, and request ceiling, then stores the signature before replying.
- The relayer receives only an operation ID and owner address. It verifies the stored signature and fixed vault call, allocates a sender nonce in SQLite, signs one raw transaction, and stores its hash and raw bytes before broadcasting.
- Retries rebroadcast the same signed bytes at the same sender nonce. A lost HTTP response therefore cannot create a second payment with a new relayer nonce.
- A mined transaction from the same relayer nonce with the same request digest is associated with that operation as a fee replacement. A different call at that nonce is reported as `replaced` and is not called a payment decision.
- `dropped` means the configured RPC supports `txpool_content`, no transaction for that sender/nonce is in its pool, the pending nonce has not advanced past it, and the operation has been absent for at least two minutes. This describes the configured RPC's pool, not every peer on the network.
- If transaction-pool data is unsupported or the evidence is incomplete, the operation remains `submission-unknown`. Never create a second operation until the original sender/nonce is reconciled.

## Owner and reviewer acceptance still required

Record these only after a person performs them. Do not use the test vault for production funds.

1. Owner deposits the documented disposable test amount and confirms the receipt and exact vault balance increase.
2. Supplier signs the fresh typed registration challenge; if its signing key differs from the payout key, both keys sign. Owner approves the full payout address and confirms payee version readback.
3. Run three distinct operations against the deployed `GuardianVault`: allowed payout to the exact approved address; same payee with altered recipient and confirmed denial/no transfer; fresh request after owner revokes the mandate and confirmed revoked-mandate denial/no transfer.
4. Open each verifier link in a browser without a wallet. Confirm decision-time context, canonical receipt, current authority, and movement evidence labels.
5. A second teammate completes the owner and wallet-free reviewer walkthrough, including keyboard-only confirmation and narrow-screen address/amount review. Record name, date, outcomes, first confusion, and artifact hashes in `evidence/phases/03.json`.
6. Complete the hosted HTTPS trust wording review for Phase 02 ID-04 separately; that item remains deferred until a reviewer performs it.
