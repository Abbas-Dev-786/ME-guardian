# Phase 02 closeout implementation plan

> Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Fix the decision-context callback bug and close the Phase 02 verification and traceability gaps, with Gate 1 ID-04 explicitly deferred by the user.

**Architecture:** Snapshot the vault policy version before external transfers, just as the payee is already snapshotted. Preserve historical deployment evidence and distinguish it from the corrected build. Record acceptance checks against exact tests and source revisions.

**Tech stack:** Existing Solidity/Foundry and Node tooling, unchanged dependencies.

**Spec:** plans/02-contracts.md and docs/project-brief.md; user request to fix issues 1–3 from the Phase 02 audit.

## Constraints and review focus

- Preserve existing work and old receipts; do not claim old runtime proves corrected bytecode.
- ID-04 is deferred, not passed. Human peer review must not be impersonated by automated review.
- Verify callback mutations, denied-intent replay, generated artifact consistency, acceptance evidence provenance, and deployment restart behavior.

## Tasks

- [x] Reproduce callback policy mutation with a failing Foundry test; snapshot policy version and rerun the suite.
- [x] Map Phase 02 acceptance IDs to actual tests and historical live observations; represent later-phase obligations explicitly.
- [x] Rebuild twice, compare build/ABI hashes, run Solidity checks and npm checks, and preserve raw outputs.
- [x] Obtain independent automated review and address findings. Commit source before recording its exact revision in acceptance evidence.
- [ ] Prepare corrected deployment handoff and explicitly identify any wallet-dependent live verification remaining.

## Progress

- Initial audit: 58 contract tests and 32 Node tests passed; policy snapshot bug and missing acceptance ledger identified. Existing live deployment is immutable and precedes this fix.
- Callback regression failed with decision version 4 instead of 2, then passed after snapshotting before transfer.
- Independent automated reviewer found deployment queue reuse, missing fresh enrollment state, stale-runtime certification, and test coverage gaps. The fix pass addressed them; deployment helper tests reproduced all three failure behaviors before correction.
- Expanded suite: 66 contract tests and 35 Node tests. Seeded invariants include invalid signatures and consumed-intent replay; re-enrollment and stale versions remain deterministic unit coverage.
- Ruling: preserve the current working directory and existing Phase 02 changes on a new closeout branch, since the task closes that uncommitted implementation.
- Ruling: historical live receipts are not current-build evidence. New wallet signatures and a second teammate's human review remain required; ID-04 stays deferred. No person is represented as having approved the changes.
