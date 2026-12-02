# Phase 01 · Prove ME Network identity and custody

**Goal.** Verify eight Gate 1 checks with the smallest implementation that exercises real ME identity, live EVM deployment, vault custody, an authorized payout, freeze and owner recovery.

**Architecture.** A Node CLI drives the checks. The single Next.js app provides a minimal owner wallet challenge and HTTPS verifier. Phase 03 extends the same routes. Minimal registry, passport and vault contracts run the authority path the full project will extend.

**Entry.** Start here. Read the [master plan](00-master-plan.md), [canonical Gate 1 criteria](../docs/project-brief.md#3-harbor-requirements-and-development-gates) and [individual check instructions](../docs/hackathon-build/build-notes.md#run-the-eight-checks). Have the team identify a disposable ME-associated owner wallet, test gas and spend funds, authorized test endpoints and an HTTPS read-only deployment route. Record unavailable inputs as blockers with owners.

## Task 01.1 · Set up a reproducible local harness

**Files.** `package.json`, `package-lock.json`, `tsconfig.json`, `eslint.config.mjs`, `.prettierrc.json`, `.prettierignore`, `web/package.json`, `web/tsconfig.json`, `web/next.config.mjs`, `web/app/layout.tsx`, `web/app/page.tsx`, `contracts/foundry.toml`, `contracts/remappings.txt`, `.gitignore`, `.env.example`, `web/scripts/gate1.mjs`, `web/scripts/lib/config.mjs`, `web/scripts/lib/evidence.mjs`, `tests/gate1.test.mjs`.

- [ ] Start from the team's versioned project checkout. Preserve the existing docs and plans. Confirm the following tools are in the current shell. On Windows, use Git Bash or WSL for Foundry's documented installer, and use a consistent Node/Foundry environment when executing the plan. [Foundry installation](https://www.getfoundry.sh/introduction/installation)

  ```powershell
  git --version
  node --version
  npm.cmd --version
  forge --version
  cast --version
  anvil --version
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync(':memory:').close()"
  ```

- [ ] Initialize the root Node package with `npm.cmd init -y`, set `type=module`, and set the root test script to `node --test "tests/*.test.mjs"`. Invoke integration tests by path with their required services running. Retain one root lockfile.
- [ ] Create `contracts/foundry.toml` with `src`, `test`, `script`, `out` and dependencies relative to `contracts/`. Record the pinned Foundry release. From the repository root, use `forge install --root contracts` with `foundry-rs/forge-std@rev=<commit>` and `OpenZeppelin/openzeppelin-contracts@rev=<commit>`. Select OpenZeppelin from a compatible 5.x release. Put `forge-std/=lib/forge-std/src/` and `@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/` in `contracts/remappings.txt`. Confirm the compiler and EVM target in Task 01.4. [Forge install](https://www.getfoundry.sh/reference/forge/install)
- [ ] Set the root package to private with `"workspaces": ["web"]`. Create `web/package.json` as private `@guardian/web`. Install pinned `next`, `react`, `react-dom`, `viem`, and `meta-earth-js-sdk` in that workspace with `npm.cmd install --workspace @guardian/web --save-exact` and explicit versions. Record the tested ME SDK revision. Install compatible pinned TypeScript and type packages. Set workspace `dev`, `build`, `start`, and `typecheck` to `next dev`, `next build`, `next start`, and `next typegen && tsc --noEmit`. Define the root scripts using the [engineering standards](engineering-standards.md#automated-checks). Create the layout and index page under `web/app/`. Keep Gate 1 UI work to the challenge and public read path. [Next.js manual installation](https://nextjs.org/docs/app/getting-started/installation) · [npm workspaces](https://docs.npmjs.com/cli/v11/using-npm/workspaces/)
- [ ] Use `web/tsconfig.json` for the app, its server and shared modules, its workers and its CLI scripts. Map `@/*` to the web workspace for app imports. Use Node-compatible imports in directly executed scripts. Check repository-level tests with the root TypeScript project. Keep web development env files under `web/`. Read manifest, evidence and database locations from validated configuration so the Next.js process and CLI resolve the same paths from their working directories.
- [ ] Install the pinned lint and formatter dependencies. Set up the root scripts, strict TS and checked ESM, formatting ignores and Foundry lint profile from the [engineering standards](engineering-standards.md#automated-checks). Configure the repository's CI to run the same checks with fixture inputs. Save the first clean result before any live deployment.
- [ ] Define config with `GUARDIAN_PROFILE` (`local` or `live-me`), `ME_ID_NETWORK`, `ME_ID_LAYER`, issuer and deployment references, `EVM_RPC_URL`, `EXPECTED_EVM_CHAIN_ID`, `CONFIRMATIONS`, `GUARDIAN_ORIGIN` for browser origin checks and the CLI verifier address, and selected asset identifier and decimals. Keep credentials and local state out of Git. Put names and safe examples in `.env.example`. Test a missing or mismatched chain setting before implementing configuration and rerun after.
- [ ] Make `node web/scripts/gate1.mjs <ID>` dispatch only the eight declared IDs. Load the chosen profile and pass the same config into each operation. Run with `--env-file-if-exists=.env` before the script name when using a local env file. Add a test for unknown ID, missing prerequisite, RPC mismatch and evidence-write failure. Report an evidenced pass only after the associated evidence and status records are durably written. A blocked or failed check exits nonzero and records its reason.
- [ ] Implement `writeGateRun({ id, status, profile, expected, observed, artifacts })` in `evidence.mjs`. Write sanitized JSON with base-unit quantities as decimal strings. Update `status.json` by writing a temporary file on the same volume and replacing it after a successful write. Run one Gate 1 evidence writer at a time. Keep older run evidence in a timestamped subdirectory or versioned artifact. Verify synthetic secret strings used in the redaction test never appear in output.
- [ ] Run `npm.cmd run check`. Confirm the invalid config, evidence and CLI tests pass alongside formatting, lint and type checks. Record tool versions, dependency revisions and command output with the setup evidence in `evidence/gate1/`.

## Task 01.2 · Prove ownership and the ME association

**Files.** `web/server/identity/challenges.mjs`, `web/server/identity/me-lookup.mjs`, `web/app/owner/page.tsx`, `web/app/owner/wallet-challenge.tsx`, `web/app/api/owner/challenges/route.ts`, `web/app/api/owner/sessions/route.ts`, `tests/identity.test.mjs`, `web/scripts/gate1.mjs`.

**Interfaces.** `issueOwnerChallenge({ address, chainId }) -> { challengeId, message, expiresAt }`, `verifyOwnerChallenge({ challengeId, signature }) -> { address, verifiedAt }`, `lookupMeAssociation({ address, network, layer }) -> { status, checkedAt, method, evidenceDigest }`.

- [ ] Add tests with a disposable EOA for wrong signer, different domain/URI, different configured chain, expiry at the boundary, altered message and concurrent replay. Verify repeated submissions produce one success. Use server-provided SIWE v1 message bytes. Generate a cryptographically random alphanumeric nonce, bind address, domain, URI, configured EVM chain ID, issued time and expiry, then persist the exact message with its ID. Use a five-minute challenge duration for this harness. Recover the signer from the exact stored message, compare all expected fields and atomically consume the nonce using a conditional SQLite update. A user-cancelled wallet signature leaves no verified session. [ERC-4361](https://eips.ethereum.org/EIPS/eip-4361) · [viem SIWE actions](https://viem.sh/docs/siwe/actions/verifySiweMessage)
- [ ] Add a minimal `/owner` page with a Client Component that asks the configured disposable owner wallet to sign the challenge. Use Node.js Route Handlers for challenge issuance and validation. Require the exact configured origin on browser writes and bound unauthenticated challenge requests. Run `npm.cmd run dev -- --hostname 127.0.0.1 --port 3000`. A test-only CLI signer may call the same functions directly. Run `node web/scripts/gate1.mjs ID-01` and confirm `wallet-challenge.redacted.json` contains the exact negative outcomes and redacted signer proof. Keep owner secrets in the wallet. [Next.js Route Handlers](https://nextjs.org/docs/app/getting-started/route-handlers)
- [ ] Add fixture tests for `hasMeId: false`, an empty main address, empty sub-account, wrong sub-account, and network exceptions. Initialize the pinned official SDK for the specified network. Convert only the challenge-proven signer using `sdk.wallet.convert0xToMeAddress`, call `sdk.identity.getMeIdBySubAccount` with the explicit identity layer, and apply the [canonical identity rule](../docs/project-brief.md#4-me-network-feasibility-documented-vs-not-validated). If validating the reciprocal path for an incomplete positive result, query the returned main address on the same network/layer and verify both returned addresses. Cache historical display evidence only. [SDK lookup API](https://github.com/openmetaearth/meta-earth-js-sdk#me-id-and-sub-accounts-sdkidentity) · [SDK response normalization](https://github.com/openmetaearth/meta-earth-js-sdk/blob/master/src/api/identity.ts)
- [ ] Run `node web/scripts/gate1.mjs ID-02` with the real proven owner. Write `me-id-lookup.redacted.json` with the method, checked time, network/layer, matched-address observation and negative fixture labels. Use a randomized digest of retained evidence. Keep raw DID and personal data out of the sanitized artifact. If the live association fails, report the exact result and withhold identity claims until resolved or formally descoped.

## Task 01.3 · Build the minimum contract path

**Files.** `contracts/src/IdentityAttestationRegistry.sol`, `contracts/src/AgentPassportRegistry.sol`, `contracts/src/GuardianVault.sol`, `web/shared/typed-data.mjs`, `contracts/test/Gate1.t.sol`, `web/scripts/lib/deploy.mjs`.

- [ ] Write the `Gate1Test` contract in `contracts/test/Gate1.t.sol` for the checks needed by Gate 1. A current claim allows one owner-controlled enrollment. A bad, expired, replayed or revoked claim fails. An enrolled agent pays the test recipient once from the configured asset. After freeze, a fresh authenticated request is denied, a non-owner recovery fails, and the owner recovers the remaining funds.
- [ ] Build the minimum contracts using the final Phase 02 interfaces and EIP-712 domains to avoid a separate toy authorization path. Deploy the identity registry, passport registry, then vault. Make the registry verify chain/domain, type, exact claimant, authorized issuer/epoch, timestamps, revocation and one-use nonce at enrollment. Passport enrollment binds caller, vault and signer. The vault resolves the mandate and approved payee, checks frozen state and pays the stored address. Keep the test fixture free of public withdrawal shortcuts. Copy the [shared contract interface](02-contracts.md#shared-contract-interface) for these entry points. [EIP-712](https://eips.ethereum.org/EIPS/eip-712)
- [ ] Run a local Anvil instance in a separate shell and run the local Solidity tests. Keep Anvil bound to loopback. Its printed accounts are local test fixtures.

  ```powershell
  anvil --host 127.0.0.1
  ```

  ```powershell
  forge fmt --root contracts --check
  forge lint --root contracts --deny warnings
  forge build --root contracts
  forge test --root contracts --match-contract Gate1Test -vv
  ```

- [ ] Keep the local logs and compare the off-chain typed-data digest to the Solidity digest in one fixed fixture. A cross-chain or cross-contract domain change must fail authentication.

## Task 01.4 · Confirm EVM compatibility, deploy and enroll

**Files.** `web/scripts/lib/chain.mjs`, `web/scripts/lib/deploy.mjs`, `web/scripts/lib/evidence.mjs`, `deployments/<profile>.json`, `web/scripts/gate1.mjs`.

- [ ] Get the intended ME EVM RPC URL and expected chain ID from the team or organizer. Compare the observed `eth_chainId` with that expected value and verify that blocks advance. Record both checks and measured read availability. The SDK's HTTP chain ID `400` default is a candidate. Its Hub/DA asset sources and Cosmos RPC configuration are different inputs. Confirm a dedicated test EVM account has sufficient gas before any live deployment. [ME EVM defaults](https://github.com/openmetaearth/meta-earth-js-sdk#evm-contract-operations-sdkcontract) · [ME Hub guide](https://github.com/openmetaearth/me-docs/blob/main/docs/development-guides/for-developers.md) · [ME faucet](https://www.mec.me/en-US/faucet)
- [ ] Run `node web/scripts/gate1.mjs ASSET-01`. Deploy with the selected compiler and explicit EVM target. Check confirmed receipt and runtime bytes for each required address. Match the local artifact and constructor/immutable values. Perform a state-changing probe and read it back. If unsupported opcode or transaction format prevents deployment, record the failed probe, choose a chain-supported target and rebuild before retrying. Store URI without credentials, block/hash, artifact and runtime hashes and receipt evidence in `rpc-chain.json` and `deployment.json`.
- [ ] Run `node web/scripts/gate1.mjs ID-03` after ID-02 and ASSET-01. Issue the claim only from the live positive association. Sign with the distinct authorized attester key. Submit the owner enrollment, verify the receipt and passport state, then run the four negative probes against the deployed path. Read-only probes may establish rejection if recorded as such. Preserve `attestation.json` with positive canonical evidence and clearly labeled negative method, block and reason.
- [ ] Store deployment addresses and original transaction hashes when broadcast succeeds. On an interrupted run, reconcile the existing hash or deploy under a new explicitly named attempt. A timeout is a pending or unavailable outcome, and cannot establish failure or authorize a duplicate write. [viem receipt waiting](https://viem.sh/docs/actions/public/waitForTransactionReceipt)

## Task 01.5 · Deposit, pay, freeze and recover

**Files.** `web/scripts/lib/asset.mjs`, `web/scripts/gate1.mjs`, `tests/gate1-assets.test.mjs`.

- [ ] Build a common `assetBalance(client, asset, account, blockNumber)` helper using the native balance for the native route and ERC-20 `balanceOf` for a token. Use a distinct recipient and relayer. Record denomination, decimals, funding provenance, and gas separately. Prefer proven native value. For a candidate token, qualify exact controlled balance deltas and exclude fee-on-transfer and rebasing behavior. Label a team token **Guardian demo test token — not MEC** unless provenance establishes otherwise. [SafeERC20](https://docs.openzeppelin.com/contracts/5.x/api/token/erc20#SafeERC20)
- [ ] Run `node web/scripts/gate1.mjs ASSET-02`. For native value, call the vault deposit entry point with value. For ERC-20, authorize the exact allowance from the depositor and call the vault token deposit. Wait for a confirmed deposit receipt and record pre/post balances, fee and referenced blocks in `deposit.json`.
- [ ] Run `node web/scripts/gate1.mjs ASSET-03` using the ID-03 mandate in full scope. Let the owner set a small cap and approve the synthetic payee. Sign one fresh intent with the enrolled agent key, submit from the relayer, and verify the receipt, actual token/native movement, exact vault debit and recipient credit in `payout.json`.
- [ ] Run `node web/scripts/gate1.mjs ASSET-04`. Freeze the vault with the owner, read the new policy version and sign a fresh otherwise valid intent. Confirm the frozen denial, consumed nonce and unchanged funds. Probe unauthorized recovery and then confirm the owner recovery receipt and exact debit/credit in `recovery.json`. Use a recovery recipient distinct from the gas payer for a clean native transfer delta, or reconcile the fee.

## Task 01.6 · Publish a minimal read path and decide Gate 1

**Files.** `web/app/verify/page.tsx`, `web/app/api/verify/mandates/[agentId]/route.ts`, `web/server/verification/mandate.mjs`, `web/scripts/gate1.mjs`, `evidence/gate1/status.json`, `evidence/phases/01.json`.

- [ ] Use a Next.js Server Component and a GET Route Handler for the configured chain/vault/mandate. Read claim and passport state from actual ME RPC on the server. Use a request-time read and mark live responses `Cache-Control: no-store`. Build once with `npm.cmd run build` and deploy the app on the Node host behind HTTPS. Use the approved public manifest and scrubbed evidence for verifier responses. Check owner challenge origin validation on that same host. Display the precise assurance wording for an evidenced observation, checked time, issuer, historical claim state and current mandate state. Include explicit unavailable state when the read fails. [Next.js request-time rendering](https://nextjs.org/docs/app/api-reference/functions/connection) · [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting)
- [ ] Open the HTTPS page from a separate browser without a connected wallet. Run `node web/scripts/gate1.mjs ID-04` against the deployed read URL and retain a sanitized human observation and the expected on-chain properties in `verifier-snapshot.json`.
- [ ] Review all eight records with the accountable owners. Each successful entry has the required environment and artifact. A local payment simulation or an arbitrary wallet/SDK lookup cannot pass the live checks. If the target asset changes, rerun deposit, payout and recovery with that asset. If the full gate fails, record go/no-go, revised claims and owner in the phase summary and delivery ledger. Halt the vault claim if live custody and outbound transfer remain unavailable.

**Exit.** All eight checks carry complete and reviewed evidence for the full project. Capture a Git commit and the approved live deployment manifest. Hand the compiler target, asset route, ABI fields, wallet mapping and observed confirmation rule to Phase 02.
