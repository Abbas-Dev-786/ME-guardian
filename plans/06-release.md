# Phase 06 · Stabilize, verify and prepare the HARBOR release

**Goal.** Prove the submitted commit is reproducible, every public claim links to evidence, and judges can view the core ME demonstration independently.

**Entry.** The [master plan](00-master-plan.md) phases 01–04 have reviewed evidence for the approved scope. Phase 05 has an explicit decision on each optional item. Read the [judge checklist](../docs/hackathon-build/build-notes.md#6-judge-handoff) and the [official competition page](https://www.mec.me/en-US/hackathon/harbor).

## Task 06.1 · Freeze scope and rehearse a clean checkout

**Files.** `README.md`, `web/scripts/verify-release.mjs`, `evidence/release/checks.json`, `evidence/phases/06.json`.

- [ ] Record the included features and excluded options. Pick the core feature that qualifies the entry, normally vault-authorized payment enforcement on ME Network. Match each public claim to a named check, reproducible artifact and accountable owner. Resolve or remove claims with only local or fixture evidence. Require the eight passes for this enrollment design. Check the README, app and video explain that any active approved supplier can be paid within policy.
- [ ] In a fresh checkout of the candidate commit, install the locked Node packages (this also provides the pinned Foundry libraries `forge-std` and OpenZeppelin, which `contracts/foundry.toml` reads from `node_modules`) and build. Keep production credentials out of the fresh checkout. Local test settings should use synthetic accounts and loopback services.

  ```powershell
  npm.cmd ci --ignore-scripts
  forge fmt --root contracts --check
  forge lint --root contracts --deny warnings
  forge build --root contracts
  forge test --root contracts -vv
  npm.cmd run check
  npm.cmd run build
  node web/scripts/verify-release.mjs
  ```

- [ ] Implement the release checker to read the pinned manifest, expected check IDs and included tiers. Verify the eight Gate 1 passes against the Gate 1 deployment and selected asset. Require passing P0 results, including `PAY-14`, `V-27` and `JOB-01`, and passing checks for each shipped option. Verify live core receipts against the final deployment manifest. Allow documented deferrals only where the approved scope excludes them. Validate artifact existence, ABI and runtime hash alignment, tested revision, appropriate local versus live provenance, and readable setup commands. Report the specific missing item and return nonzero for failed release conditions. Add tests for missing evidence, wrong manifest hash and excluded features.
- [ ] Run the local and live suites as prescribed. Capture the [required quality and review evidence](engineering-standards.md#review-and-release), including Foundry lint version, results and disposition of findings. Rerun affected checks when implementation, runtime config, addresses, evidence redaction, or public routes change. Keep generated evidence separate from the source revision it evaluates. Record the final submission commit after all changes, then verify which source and builds it contains.

## Task 06.2 · Independently reproduce the result

**Files.** `README.md`, `ops/processes.md`, `evidence/release/reviewer-notes.json`, published deployment manifest and public evidence bundle.

- [ ] Have a teammate who did not build the flow run the README from the fresh checkout. Have a payment operator complete the supplier approval and payment walkthrough using synthetic data. Record elapsed time, completion, first point of confusion and what participants understand about ME ID association and authority. Repeat the Phase 03 usability tasks against the release candidate. Record whether the observed problems were resolved and link both sets of results.
- [ ] Deploy one release of the app and its private Workers (identity, payment signer, payment relayer, payment jobs, `guardian-ops`) through the staged Cloudflare release (`docs/cloudflare-staging.md`, `scripts/prepare-cloudflare-release.mjs`). For a local run, start the role hosts with `npm run guardian:d1`, `guardian:identity`, `guardian:signer`, `guardian:relayer` and `guardian:jobs` (`docs/phase03-release-runbook.md`). In `ops/processes.md`, record each Worker name and version, its bindings, required secret and variable names, and its schedule or restart behavior. Give each Worker its own credentials and storage. Expose only the web app. Confirm `GROQ_API_KEY` is present only in the jobs Worker's configuration. Run the Phase 03 route-boundary smoke test against the single origin and the arena-disabled check if it ships.
- [ ] Open at least one allowed and one denied proof via `/verify` in a browser without a wallet or developer credentials. Verify addresses, movement, receipt status, emitter, event, request hash and mandate state against the RPC, explorer or raw records. Confirm the historical payee stays correct after a current-state change. In the owner walkthrough, check keyboard focus, dialog cancel and confirm, and full address and amount readability at a narrow viewport.
- [ ] Run a read-path outage exercise. Check archived proof remains usable with a clear source block/time, and current reads are labeled unavailable. If public arena writes ship, exercise the disabled mode and check production verifier reads remain available. Review the published artifacts for secrets, reusable signatures, personal data and unsupported asset or KYC claims.
- [ ] Record the exact URL or local instructions and test reviewer access from a browser with the same permissions a judge will receive. If the repo is private, confirm judge review access. Mirror the evidence needed for the video in the submission package.

## Task 06.3 · Record the video and package the submission

**Files.** `README.md`, `evidence/release/submission-checklist.md`, video/demo artifact references.

- [ ] Prepare the English project description, target users, business problem, core features and exact ME integration. Include repository link, final commit, reproducible instructions, public demo or local run path, deployed addresses, ABI, asset provenance, run records and tested limitations. If using pre-existing work, identify the baseline and event-period changes in commits.
- [ ] Record a 3–5 minute video with English narration or subtitles. Target 4:30 using the [brief's timing](../docs/project-brief.md#16-user-experience-and-demo-4-minutes-30-seconds). Show exact owner and payee authorization, the real model proposal, allowed payment, confirmed changed-address denial, revocation and wallet-free verification. Label recorded live sessions by their capture time and distinguish them from fixture replays.
- [ ] Map evidence to the five organizer criteria. Link verified build and stability artifacts for technical implementation, live ME receipts for ME application, observed walkthrough feedback for product value and UX, and the integrated exact-payout and verifier workflow for innovation. Confirm the submission includes one core feature running on ME Network. [Official judging and submission requirements](https://www.mec.me/en-US/hackathon/harbor)

## Task 06.4 · Hand off to the captain and preserve review access

**Files.** `evidence/phases/06.json`, redacted submission confirmation reference.

- [ ] The captain privately checks the registered team name, captain ME ID, 2–5 person roster and ME ID advanced certification for all members. Verify portal access from the organizer's announced community channel. The captain submits the reviewed package before **December 21, 2026 at 15:59 UTC / 21:29 IST** and keeps the edit link and submission confirmation private.
- [ ] Preserve access to the submitted version for December 24 review. Recheck availability for January 15, 2027 Demo Day using the organizer's detailed schedule. Keep the archived reference demo available if provider, network or arena writes are offline. [Official schedule](https://www.mec.me/en-US/hackathon/harbor)

**Exit.** The captain can reproduce the submitted ME feature from the final commit, a reviewer can open its evidence without developer credentials, and the team has a private submission confirmation and a tested review access path.
