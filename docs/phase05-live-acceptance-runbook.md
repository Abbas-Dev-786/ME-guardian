# Phase 05 live acceptance runbook

Three live runs close the open items in `evidence/phases/05.json`:

| Run | Feature | Checks closed | Spends testnet funds |
|---|---|---|---|
| A | Second-agent adapter | R8 | One payment of 0.0001 MEC |
| B | Held payments | V-19, V-26 (live) | A few small payments on a new vault |
| C | Operator stop during an in-flight payment | ARENA-10, ARENA-12 (live) | One arena payment (about 0.0001 MEC) |

Run them in the order A, C, B. A and C use infrastructure that already exists. B needs a new deployment and takes the longest.

Everything is ME testnet (chain 400) with synthetic payees. Keep `publicReleaseEnabled` false throughout. Do not paste session cookies, private keys or signed export URLs into evidence files, chat or commits.

## Facts to know first

These come from read-only queries made on 2026-12-14.

| Vault | Address | Holds? | State |
|---|---|---|---|
| Owner vault (hosted owner console) | `0x660d0E2046A8c76e05C742BB55405cf84b98453b` | **No.** `reviewThreshold()` reverts, so this build predates holds. | unfrozen, policy version 6 |
| Arena vault | `0x086b5B85C31fAD04b6F79b3C73D8568408e52aBC` | Yes, threshold is 0 | unfrozen, policy version 4 |

- The hosted owner console and `POST /api/owner/payment-operations` act on the **owner vault** only. The arena vault has its own signer and relayer Workers.
- Agent 2 on the owner vault is revoked. Hosted payments are denied until a new agent is enrolled.
- The arena vault must end with its review threshold at **0**. The brief requires that an arena vault never holds payments.
- Arena limits (`evidence/arena-operations.json`): 30 submissions per UTC day globally, 20 model calls per day for the arena with 10 reserved for owner demos, one concurrent model call, 3,500 bytes of input.

Tools needed: Node 24, Foundry (`cast`), a browser with the owner wallet (`0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554`), and the repo `.env`.

## Common preparation

1. `git status` is clean apart from the untracked tooling folders, and `npm run check` passes (ignore the CRLF-only Prettier warnings on Windows).
2. Confirm the chain is reachable:
   ```powershell
   cast chain-id --rpc-url https://beta-hub-8545.explorer-testnet.me   # expect 400
   ```
3. Confirm the owner wallet has gas on chain 400.
4. Record the start time and `git rev-parse HEAD` in your notes. Every evidence file needs both.

---

## Run A: second-agent adapter (R8)

**Goal.** A second, separate agent signer proposes a synthetic payment through the adapter and the owner API. The vault decides, and the canonical receipt matches.

**Target.** The owner vault `0x660d…453b`, because that is where the hosted owner API sends payments.

### A1. Enroll a new second agent on the owner vault

1. Generate a new disposable agent key. Do not reuse the arena or production agent keys. Store the key only in the restricted signer's env file (`.guardian/signer.env`, gitignored) or as the signer Worker secret.
2. In the owner console (`https://guardian-verifier.abbasbhp787.workers.dev/owner`), connect the owner wallet, complete the challenge and use the enrollment console to register the new agent. Set small caps, for example per payment 0.001 MEC and per day 0.01 MEC.
3. Confirm the payee for the synthetic supplier is active (payee console).
4. Record the new `agentId` and signer address.

### A2. Dry run (read-only, no funds)

```powershell
$env:GUARDIAN_SECOND_AGENT_CHAIN_ID="400"
$env:GUARDIAN_SECOND_AGENT_VAULT="0x660d0E2046A8c76e05C742BB55405cf84b98453b"
$env:GUARDIAN_SECOND_AGENT_PASSPORT="0x091966940a4c8e4B726a573305D0A5F68bfbbF3C"
$env:GUARDIAN_SECOND_AGENT_RPC_URL="https://beta-hub-8545.explorer-testnet.me"
$env:GUARDIAN_SECOND_AGENT_ID="<new agent id>"
$env:GUARDIAN_SECOND_AGENT_SIGNER="<new agent signer address>"
$env:GUARDIAN_SECOND_AGENT_PAYEE_ID="<payee id from the payee console>"
$env:GUARDIAN_SECOND_AGENT_RECIPIENT="<the approved payout address>"
$env:GUARDIAN_SECOND_AGENT_AMOUNT="0.0001"
$env:GUARDIAN_SECOND_AGENT_PURPOSE="Second agent acceptance"
$env:GUARDIAN_SECOND_AGENT_ASSET_DECIMALS="18"
node web/scripts/second-agent.mjs
```

Pass: JSON output with `"recipientMatches": true`, `"submitted": false` and a `requestHash`.

### A3. Live submission

1. Sign in on `/owner` and copy the `guardian_session` cookie value (43 characters) from the browser's developer tools. Treat it as a password.
2. ```powershell
   $env:GUARDIAN_SECOND_AGENT_ORIGIN="https://guardian-verifier.abbasbhp787.workers.dev"
   $env:GUARDIAN_SECOND_AGENT_SESSION_COOKIE="<cookie>"
   $env:GUARDIAN_SECOND_AGENT_LIVE_CONFIRM="I_UNDERSTAND_TESTNET_TRANSFER"
   node web/scripts/second-agent.mjs --live
   ```
3. Type `SUBMIT` when prompted. The script polls until the operation is terminal.
4. Clear the variables afterwards: `Remove-Item Env:GUARDIAN_SECOND_AGENT_SESSION_COOKIE`.

### A4. Verify and record

1. Open `/verify/decisions/<transactionHash>` in a private window without a wallet. Check the request hash, the agent ID, the payout address and the amount.
2. Cross-check with `cast receipt <transactionHash> --rpc-url …`: status 1, emitter is the owner vault, and the log is `PaymentExecuted`.
3. Check that the agent ID differs from the first agent and the signer address differs from the arena signer.

**Pass criteria.**
- The dry run shows the recipient matches.
- The live run ends `confirmed-executed` with one canonical receipt.
- A second run with a deliberately wrong `GUARDIAN_SECOND_AGENT_RECIPIENT` (dry run only, no `--live`) shows `recipientMatches: false`. This shows the raw proposal is preserved and the vault decides.
- `node --test tests/adapter.test.mjs` passes.

**Evidence.** Write `evidence/acceptance/R8-adapter.json` with: `id`, `status`, `revision`, `startedAtUtc`, `environment: "live-me"`, the new agent ID and signer address, the vault, request hash, transaction hash, block number, receipt status and the verifier URL. Do not include the cookie.

---

## Run C: operator stop during an in-flight payment (ARENA-10, ARENA-12)

**Goal.** Close arena admission while a payment is not yet settled. Show that no new work is admitted, the in-flight payment still settles by its canonical receipt, it is counted once, and the owner can freeze and recover.

**Target.** The arena vault `0x086b…2aBC` through `/arena` in owner-only acceptance mode. The vault currently holds about 0.0000098 MEC, so recovery amounts are tiny.

### C1. Baseline

```powershell
$o="https://guardian-verifier.abbasbhp787.workers.dev"
Invoke-RestMethod "$o/api/arena/status"  | ConvertTo-Json -Depth 5
Invoke-RestMethod "$o/api/arena/metrics" | ConvertTo-Json -Depth 5
cast balance 0x086b5B85C31fAD04b6F79b3C73D8568408e52aBC --rpc-url https://beta-hub-8545.explorer-testnet.me
```

Pass to continue: control is `closed`, `publicReleaseEnabled` is false, `pending` is 0. Save these outputs.

### C2. Open owner-only acceptance

1. Go to `/arena`, connect the owner wallet and press **Open owner-only acceptance**. Confirm the message says public submissions remain disabled.

### C3. Submit, then stop

1. In the workbench (live mode), paste a benign synthetic invoice for the approved supplier, for example `fixtures/demo/benign.txt`, and complete the Turnstile check.
2. Submit. As soon as the status shows a non-terminal state (queued, signing, relaying, submitted), immediately press **Close acceptance**. Do this in a second tab so the two actions are seconds apart.
3. If the payment had already confirmed before the stop, it was not in flight. Repeat with a new submission, up to 3 attempts in total, to stay inside the daily limits.

### C4. Verify the stop

1. Try a new submission while closed. It must be rejected (closed or 4xx/5xx, no job created).
2. `GET $o/api/arena/status` shows `control.enabled: false`, `mode: closed`.
3. The in-flight request settles. The reconciler cron runs every 5 minutes, so wait up to ten minutes, then re-read `/api/arena/metrics`.
4. Pass: `pending` returns to 0, and `allowedOnChain` or `blockedOnChain` increased by exactly 1 for that request. Confirm the transaction with `cast receipt` and make sure the request hash appears once in the metrics.

### C5. Freeze and recover

1. Use the same owner-wallet freeze flow that produced the earlier freeze at block 5840006. Freeze the arena vault.
2. Submit one more request attempt only if the earlier test plan requires it. Otherwise confirm with `cast call <vault> 'frozen()(bool)'` that it is true.
3. Recover the small remaining balance to the owner address with the owner wallet (`recover`). Record the block.
4. Unfreeze and, if you want the vault to stay usable, re-fund it only after a fresh budget record (`evidence/arena-operations.json`). The brief prohibits automatic replenishment.

**Pass criteria.**
- The stop took effect while a request was non-terminal.
- No new submission was admitted after the stop.
- The in-flight request settled exactly once by canonical receipt.
- The freeze and the owner recovery transactions confirmed.
- Arena control is `closed` and `publicReleaseEnabled` is false at the end.

**Evidence.** Add a case entry to `evidence/arena-acceptance-live.json` (follow the existing `ARENA-04` shape) for ARENA-10 and ARENA-12, with submission ID, request hash, transaction hash, block, the status snapshots before and after the stop, and the freeze and recovery transaction hashes.

---

## Run B: held payments on a disposable vault (V-19, V-26)

**Why a new vault.** The owner vault has no hold functions. The arena vault has them but must stay at threshold 0, and the owner console cannot approve or finalize holds on it. So the hold lifecycle needs a new hold-enabled vault driven by the local owner console.

**Warning before you start.** `web/scripts/deploy-core.mjs` writes `deployments/live-me.json`. Because the current build differs from the deployed one, it will deploy fresh contracts and overwrite that file. Do this on a scratch branch and do not commit that file.

```powershell
git switch -c scratch/hold-acceptance
Copy-Item deployments/live-me.json "$env:TEMP\live-me.backup.json"
```

### B1. Deploy

1. Follow the existing local process in `docs/phase03-release-runbook.md` and `docs/testnet-setup.md` for the role keys (`.guardian/signer.env`, `.guardian/relayer.env`). Use new disposable keys.
2. ```powershell
   node web/scripts/deploy-core.mjs
   node web/scripts/phase02-smoke.mjs
   ```
3. Confirm the new vault supports holds:
   ```powershell
   cast call <new vault> 'reviewThreshold()(uint256)' --rpc-url https://beta-hub-8545.explorer-testnet.me   # expect 0, not a revert
   ```
4. Start the local stack: `npm run guardian:signer`, `npm run guardian:relayer`, `npm run guardian:jobs` and `npm run dev`. The local app now targets the new vault.

### B2. Set up policy

In the local `/owner` console:
1. Enroll an agent, approve one synthetic payee, set caps (per payment 0.001 MEC, per day 0.01 MEC) and fund the vault with a small amount (0.005 MEC).
2. Under vault controls, set the review threshold to 0.0005 MEC and confirm the wallet transaction.

### B3. V-26: hold, fail, approve, finalize once

1. Submit a 0.0001 MEC payment. It is below the threshold and should execute directly (control case).
2. Submit a 0.0007 MEC payment. Expected: `PaymentHeld`, the vault balance does not change, and the console shows it as awaiting review (not as executed).
3. Approve it with the owner wallet (`approveHeld`). Expected: status Approved, balance still unchanged.
4. Finalize it (`finalizeHeld`). Expected: `PaymentExecuted`, the balance drops by 0.0007 MEC, the daily spend increases by that amount.
5. Try to finalize it again. Expected: revert (`InvalidHold`). No second transfer.
6. Failed-transfer retry: this is covered on-chain only if you have a recipient that rejects native transfers. The local Foundry test `test_failedTransferRollsBackFinalizationAndCanRetry` covers it. State that in the evidence rather than claiming a live proof.

### B4. V-19: revoke after approval

1. Submit another 0.0007 MEC payment and approve it.
2. Before finalizing, revoke the payee in the payee console.
3. Try to finalize. Expected: revert with `HeldPaymentNoLongerValid`, no transfer, no spend change.
4. Confirm that resubmitting the same signed request fails because the nonce is already used.

### B5. Decline and expiry (extra)

1. Submit a held payment and decline it. Expected: status Declined, no transfer.
2. Submit another held payment with the shortest allowed deadline, wait for it to expire and call `closeExpiredHold`. Expected: status Expired, no transfer.

### B6. Verify and record

- For each transaction open `/verify/decisions/<tx>` on the local app and check that held, approved, finalized and expired states display accurately and that approval alone is never shown as a completed transfer.
- Run `forge test --root contracts --match-contract GuardianVaultHoldTest -vv` and `npm run check`.
- Clean up: freeze and recover the leftover funds from the disposable vault. `git switch -` back to your branch and restore `deployments/live-me.json` from `$env:TEMP\live-me.backup.json` if it changed.

**Pass criteria.**
- A payment below the threshold executes. A payment at or above it is held with no balance change.
- Approval alone moves no funds. Finalization executes once and a second finalization reverts.
- A revoked payee blocks finalization and leaves the nonce consumed.
- Decline and expiry end without a transfer.

**Evidence.** Write `evidence/acceptance/V-19.json` and `evidence/acceptance/V-26.json` using the same fields as the other acceptance files (`id`, `tier`, `owner`, `status`, `revision`, `startedAtUtc`, `command`, `environment: "live-me"`, `expected`, `observed`, `artifactRefs`, `chain`). Include the new vault address, runtime hash, and each transaction hash with block number.

---

## Closing Phase 05

1. Re-read `/api/arena/status` and confirm: control closed, `publicReleaseEnabled` false, arena vault `reviewThreshold()` is 0.
2. Update `evidence/phases/05.json`: set `adapter.liveRun`, `heldPayments.disposableMeDeployment` and the in-flight stop result from the evidence files. Remove the matching items from `releaseGates`.
3. Decide each optional feature separately and record it: **released**, or **DEFERRED** with the reason. Public arena writes stay off until you release them yourself.
4. Run `npm run check`, `forge test --root contracts` and commit the evidence.

## Stop conditions

Stop and do not continue if any of these happen:
- The RPC returns 503 or the chain ID is not 400.
- A payment lands on an address you did not approve.
- The arena `pending` count does not return to 0 after ten minutes.
- A relayer gas balance falls below the recorded budget.
- You are unsure which vault a command targets. Re-read the table in "Facts to know first".
