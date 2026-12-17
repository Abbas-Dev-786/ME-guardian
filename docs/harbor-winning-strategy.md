# HARBOR winning strategy

Written 2026-12-08; section 1 updated 2026-12-17. Sections 2 to 10 are the plan as written on 2026-12-08. Submission deadline: 2026-12-21 15:59 UTC. Source: [HARBOR event page](https://www.mec.me/en-US/hackathon/harbor) and the repository evidence files.

## 1. Where the project stands

| Phase | Status on 2026-12-17 | Evidence |
|---|---|---|
| 1 Gate 1 | PASS, all 8 checks including ID-04 | `evidence/gate1/status.json`, `evidence/phases/01.json` |
| 2 Contracts | PASS | `evidence/phases/02.json` |
| 3 Console and verifier | Deployed. Moiz's recheck (keyboard-only, narrow screen) not yet recorded | `evidence/phases/03.json` |
| 4 Model demo | PASS. DEMO-01 recorded live with a Groq model | `evidence/phases/04.json`, `evidence/acceptance/DEMO-01.json` |
| 5 Optional features | Arena built and deployed, closed to the public. Agent API v1 and `guardian-agent-mcp` on npm. Held payments implemented, not released | `evidence/phases/05.json`, `docs/phase5/README.md` |
| 6 Release | Not started | `plans/06-release.md` |

The multi-user platform (vault factory, tenant isolation, per-agent routing, agent API) was built on top of this between 2026-12-15 and 2026-12-17; see `docs/release/acceptance.md`.
## 2. Judging criteria and where we stand

| Criterion | Weight | Position |
|---|---|---|
| Technical implementation | 30% | Strongest area: contracts, signer/relayer isolation, idempotent retries, verifier, evidence files, 74 passing tests. |
| ME application | 25% | Strong: ME ID binding, vault on chain 400, run records. Make the ME ID link visible in the demo. |
| Product value | 20% | Medium: testnet only, trusted attester. Reusability (adapter) raises it. |
| Innovation | 15% | Medium-high: agent authority bound to ME ID and enforced by the vault. |
| User experience | 10% | Weak: reviewer found navigation and wording hard. Recheck pending. |

## 3. Realistic odds

No feature set gets first prize to 50-80%. First prize is one award across all four groups, and other entries are unknown.

| Scenario | First prize | Top 3 |
|---|---|---|
| Ship as-is, no real-model demo | low, under 10% | low |
| Core finished and packaged well | about 15-25% | about 50% |
| Core finished plus items in section 5 | about 30-40% (ceiling) | about 60-70% |

These are judgment estimates, not calculations.

## 4. Direction: do not pivot

About 13 days remain. The contracts, verifier and evidence are the hard part and already exist. A pivot would discard them. Sharpen the current direction.

Track note: the event page has no "AI and Infrastructure" track. The fitting group is "AI, identity and data" (verifiable identity and AI agents, data authorization, AI content provenance). Rankings are unified across groups, so the label does not change prize eligibility. Pitch Guardian as infrastructure: a payment-authorization layer any AI agent can plug into.

## 5. Work plan in priority order

### P0. Finish the core (must complete)
- Obtain a scoped Groq key. Create `.guardian/jobs.env`. Run Groq qualification.
- Finalize reviewed synthetic invoice fixtures. Record hashes.
- Run JOB-01 scenarios: restart, concurrent retry, stale policy, gas shortage, replacement.
- Capture DEMO-01: allowed payment, changed-address denial, post-revocation denial, canonical receipts, wallet-free reviewer results.
- Prove native MEC movement for the successful payment, or state clearly why the RPC cannot supply a trace.
- Commit all Phase 4 work.
- Get Moiz's recheck, including keyboard-only and narrow-screen outcomes. Record it in `evidence/phases/03.json`.

### P1. Pitch as infrastructure
- Publish the adapter (Task 05.4) as a package with a 20-line quickstart.
- Ship the second-agent example against the same vault.
- Write one page explaining the ME ID-bound agent mandate model.

### P2. Add provenance (no contract change)
- Hash the invoice and the model's raw proposal.
- Show both hashes on the verifier next to the receipt.
- Claim only what the hashes prove: which inputs preceded a payment.

### P3. Make the ME integration visible
- Show the ME ID association and the on-chain check in the video.
- Show at least one transaction on the ME explorer.

### P4. Fix first-time-user experience
- Add a guided demo mode with sample data so a judge sees the full flow in about 60 seconds without setup.
- Re-run owner and wallet-free reviewer walkthroughs against the release candidate.

### P5. Public arena (only if stable)
- Build "Break the vault" with separate vault, budgets and a kill switch (Tasks 05.1-05.3).
- Ship only if all `ARENA-01` through `ARENA-13` pass.
- Hard cutoff: if not stable by 2026-12-17, defer it and record `DEFERRED` with reasons.

### Skip
- Held payments (P2 contract change). Late redeployment risks the working entry.
- New chains, new tracks, or any feature without receipts.

## 6. Schedule

| Dates | Work |
|---|---|
| Dec 8-12 | P0 core, commit Phase 4 |
| Dec 12-14 | P1 adapter, P2 provenance, P4 UX, Moiz recheck. Draft video and README |
| Dec 14-17 | P5 arena, only if core is evidence-complete |
| Dec 17-18 | Stabilize. Clean-checkout rehearsal (Task 06.1) |
| Dec 19-20 | Record video, package submission, test judge access from a different account and browser |
| Dec 21 | Buffer. Submit well before 15:59 UTC |

## 7. Demo video (3-5 minutes, English)

One story:
1. The agent reads an invoice.
2. The model proposes a changed address.
3. The vault denies it on chain.
4. A judge opens the public verifier without a wallet and checks the receipt.
5. A revoked agent is also denied.

Then state limitations honestly. Show the arena briefly only if it shipped.

## 8. Submission checklist

HARBOR requires:
- [ ] Project description: target users, problem, core features, ME access methods. State the existing foundation and use commits to show new work (judging covers only work from the hackathon).
- [ ] Repository link, final commit, run instructions. If private, grant review access.
- [ ] 3-5 minute demo video with English narration or subtitles.
- [ ] Online experience entry or local execution instructions.
- [ ] Run records: contract, transaction or call records on ME Network.
- [ ] Team of 2-5, all members with ME ID advanced certification.
- [ ] Registration confirmed. The event page listed a registration deadline of 2026-11-29. Confirm your team is registered before doing anything else.

## 9. Known limitations to disclose

- Identity association relies on a trusted attester.
- A payee can change after the console's final proof check but before the owner's approval transaction is mined. A full fix needs a contract change.
- Testnet assets only.
- Native movement for an executed payment is attributed from block balance changes, because the RPC provides no transaction trace.

## 10. Risks

| Risk | Mitigation |
|---|---|
| Phase 4 slips | Cut the arena first, then the adapter |
| Broken public arena during judging | Ship only after all ARENA checks pass, with a kill switch and archived read-only mode |
| Overclaiming | Every public claim links to a named evidence file |
| Hard-to-follow demo | One story, guided demo mode, short video |
| Judge cannot access the project | Test access from a different account and browser before submitting |
| Leaked secrets in artifacts | Review the evidence bundle. Treat the D1 backup log (signed export link) as sensitive and keep it out of the repository |
