For Guardian, use the Meta Earth Hub testnet. Its faucet gives you 2 test MEC per address per day. If you already have a test wallet with a public address starting with me1, skip to step 3. Official Meta Earth faucet

1. Create a test account. Open MetaMask, click the account selector at the top, and add a new account. Name it Guardian Test, select it, and copy its public Ethereum address starting with 0x. Keep your recovery phrase and private key private. MetaMask account guide
2. Get the me1 address for that same account. Open PowerShell in C:\Users\abbas\Desktop\guardian and run these two lines. Paste your public 0x address when prompted. The second line prints the me1... address to use in the faucet.

   $walletAddress = Read-Host "Paste your public 0x address"
node web/scripts/convert-me-address.mjs $walletAddress
3. Claim your tokens. Open the faucet, select Faucet → Hub, and paste your me1... address into Wallet Address. Enter your email, click Code, enter the verification code from your inbox, then click Claim. Open the faucet
4. Check your balance. After the claim confirms, search for the same me1... address in the testnet explorer and check its Hub balance. Open the testnet explorer

If you’re also testing Guardian’s identity check, the faucet page has a separate Testnet ME ID tab. The token claim funds your account. Use that tab when you need a test identity as well. Meta Earth Developer Center

me1gygt9qlldvd7x8zglj4cfar4ztkh4d25ghw68c

## Guardian identity check

Completing the faucet's Testnet ME ID application creates or verifies the ME ID record. It does not by itself prove that the funded EVM account is attached as that ID's sub-account. Guardian checks this relationship with `getMeIdBySubAccount` on the Hub testnet.

The testnet ME ID was issued directly to the converted MetaMask address as a primary account. Guardian now checks that primary address as well as linked sub-accounts. The live ID-02 lookup passed on December 3, 2026; rerun it after changing the owner or identity environment:

```powershell
node --env-file-if-exists=.env web/scripts/gate1.mjs ID-02
```

Do not share a recovery phrase, private key, identity documents, or verification codes.

## Phase 1 transaction review

From the repository root, start the owner page with `node web/scripts/owner-console.mjs`. Visit `http://127.0.0.1:3000/owner` in the browser with MetaMask, select the proven owner, and sign the ownership challenge. Start the local D1 service first (`npm.cmd run guardian:d1`); the CLI and this process share its identity database, and the CLI also needs the operator token (see `docs/phase03-release-runbook.md`). Run `node web/scripts/run-custody-gate.mjs` in a second terminal to sequence the deployment, enrollment and custody checks. Use **Review in MetaMask** for each labeled transaction.

Run each check from the repository root, using `node --env-file=.env web/scripts/gate1.mjs <ID>`. After ID-01 and ID-02, run ASSET-01, ID-03, ASSET-02, ASSET-03 and ASSET-04 in that order. ASSET-01 uses the compiled Foundry artifacts. If a broadcast is interrupted, rerun the same check. When the page has an outstanding wallet reservation, the recovery field accepts the original public transaction hash from MetaMask activity.

The native exercise deposits 0.001 test MEC, pays 0.00025 test MEC to a synthetic payee, and recovers the remaining 0.00075 test MEC to the owner. The owner separately reviews the gas funding for a distinct relayer. The CLI keeps test signer material in the local-only operator database under the ignored `.guardian/d1-state` directory. Keep that directory private, keep it out of backups and evidence archives, and retain it through recovery.

## Phase 2 core deployment

Set `.env` to the `live-me` profile, the ME Hub testnet RPC, chain ID `400`, and the expected owner address. Start the owner console with `node web/scripts/owner-console.mjs`, connect the same owner wallet at `http://127.0.0.1:3000/owner`, then run this command in a second terminal:

```powershell
node --env-file-if-exists=.env web/scripts/deploy-core.mjs
```

The script deploys the identity registry, passport registry and native-asset vault, links the registries, and initializes the Phase 2 issuer. It pauses at each labeled owner transaction until it is signed in the owner page and confirmed on chain. Keep `.guardian/d1-state` between runs so an interrupted deployment can resume its transaction queue. Labels include the compiler bytecode build digest: changed bytecode gets a new queue, while the same build resumes its existing queue. A completed matching deployment is verified and reused without resetting issuer state. On success, it writes `deployments/live-me.json` and a deployment evidence artifact. Every replaced manifest is archived as `deployments/live-me-<vault-address>.json`; the existing `live-me-phase01.json` is retained.

After deployment, leave the owner console running and run `node --env-file-if-exists=.env web/scripts/phase02-smoke.mjs` in another terminal. It enrolls a fresh agent, deposits native test MEC, submits an approved payment, checks wrong-recipient and frozen denials, broadcasts a controlled unauthorized recovery that mines as a revert, and verifies owner recovery. It then rotates and quarantines the original issuer epoch, confirms old-epoch enrollment and payment are rejected, confirms a revoked mandate is denied, and enrolls a fresh agent under the unaffected current epoch. The separate `Phase 02 smoke` transaction labels keep this queue independent from Gate 1 receipts.

Smoke labels also include the vault address. Before queuing any writes, the smoke runner checks the manifest creation-bytecode hashes against the local artifacts and checks live runtime against both the compiler template and recorded runtime hash. An old deployment cannot certify a corrected build. A smoke pass updates its individual check; overall Phase 02 remains in progress until its remaining review and handoff checks are recorded. Acceptance files under `evidence/acceptance/` distinguish local contract assertions, historical live receipts, and later verifier/demo obligations.

Gate 1 ID-04 remains deferred by the user's December 4 instruction. For the Cloudflare release, follow `docs/cloudflare-staging.md`; the former direct publisher is disabled because a workspace build can embed local environment files. Prepare and review the release configuration before publication. Set `GUARDIAN_VERIFIER_ORIGIN` to the published HTTPS origin. A reviewer opens `/verify` in a wallet-free browser and records their observation in `.guardian/verifier-review.json` with `url`, `reviewer`, `checkedAt` (UTC), `walletConnected: false`, `mandateState` and the `claimHash` from the mandate API. The CLI compares the rendered page and public API with a canonical chain read before recording a pass.
