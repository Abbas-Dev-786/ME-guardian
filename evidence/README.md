# Evidence

Records of tests and live runs on the Meta Earth Hub testnet (chain 400, test MEC). They are JSON files written by scripts or by an operator after a run. They hold no private keys or session cookies. Each file says what was checked and what was observed.

Per-phase summary files (`evidence/phases/`) and many failed Gate 1 attempts were removed when the documentation was rewritten. The full history is in git. Use `git log -- evidence` to find it.

| Path | What it holds | Claims it backs |
| --- | --- | --- |
| `gate1/status.json` and `gate1/runs/` | The eight Gate 1 checks (ID-01 to ID-04, ASSET-01 to ASSET-04). Each has a PASS status and cites the runs that back it. | Wallet signature check, ME ID association lookup, enrollment with on-chain rejection probes, a wallet-free read of the mandate, contract deployments, native MEC deposit, signed payout, frozen denial and owner recovery on chain 400. |
| `acceptance/` | One file per acceptance item (`ID-*`, `PAY-*`, `V-*`, `JOB-01`, `RELAYER-RECONCILIATION-01`, `DEMO-01`). | `DEMO-01.json` holds the three live demo runs: an executed payment, a changed-address denial (reason 10) and a denial after revocation (reason 2). The README table of runs comes from it. |
| `model/` | `groq-qualification.json` (the qualified model and its test results) and `groq-limits.json` (provider limits measured at the time). | Which model the jobs Worker uses (`GUARDIAN_MODEL_ID`). |
| `runs/` | Records of the first live deployment and smoke run on chain 400 (`phase02-live-deployment.json`, `phase02-live-smoke.json`). | That the original vault and registries were deployed and exercised live. |
| `phase2/staging-two-owner.json` | Two-owner check on staging. | Two wallets each create a factory vault and see only their own. Cross-vault, legacy-vault and no-session requests are refused. |
| `phase3/staging-smoke.json` | Staging smoke check of the per-agent routes. | The new routes behave as documented without sending keys or transactions. |
| `phase4/` | `staging-smoke.json`, `staging-live-payments.json`, `production-smoke.json`, `platform-claims.json`. | Live two-tenant payments on staging, production checks after the multi-user release, and the on-chain platform claims. `scripts/verify-platform.mjs` writes `platform-claims.json`. |
| `phase5/` | `production-smoke.json` and `independent-agent/` (`agent.mjs`, `report.json`). | The agent API on production, and an agent written from the docs alone that passed 12 of 12 checks on chain 400. |
| `external-mcp-agent/` | `run.mjs` and `transcript.json`. | An MCP client agent paying on production through `guardian-agent-mcp` only (2026-12-19): paid, denied redirection, owner-prepared payment confirmed. The script chooses the tools. |
| `assistant-mcp-session/` | `session.mjs`, `log-proxy.mjs`, `transcript.json`, `conversation.md`, `payment-record.md`. | Kiro CLI choosing Guardian's MCP tools from plain-language requests on production (2026-12-20), with `guardian-agent-mcp@2.1.0` from npm: paid, denied redirection (reason 10), owner-prepared payment confirmed. The folder's README lists the limits of this record. |
| `demo/` | `me-id-enrollment.json`. | ME ID lookups (missing and associated), the on-chain refusal of a claim not signed by Guardian's issuer, the current enrollment and a revocation. |
| `release/` | `platform-claims.json` and `staging-drills.json`. | On-chain claims read on 2026-12-17, and freeze, recovery and agent replacement drills on staging. |
| `arena-acceptance-live.json`, `arena-live-status.json`, `arena-operations.json` | Arena status, one owner-only live arena payment (ARENA-04), model-refusal cases (ARENA-03), operating limits. | The arena works end to end in owner-only mode. It is closed to the public. |

The folder names `phase2` to `phase5` are the names the files were written under. They are kept so the links in git history and in the records still work.

## What the evidence does not cover

- The four arena checks that were planned but have no evidence file: a live run of the second-agent adapter (R8), live held-payment runs on a hold-enabled vault (V-19, V-26), and the operator stop during an in-flight arena payment (ARENA-10, ARENA-12). Held payments are covered by Foundry tests only.
- Any run after 2026-12-18 (invoice upload, OCR, UI redesign). They have unit tests (`tests/invoice-file.test.mjs`, `tests/ocr-assets.test.mjs`) but no live acceptance record.
- Independent review. Reviews of tenant boundaries and security were done by automated reviewers inside this project. No outside auditor reviewed the contracts or operations.
- A beta with real participants. No participant logs exist.

See [`docs/release/acceptance.md`](../docs/release/acceptance.md) for the checklist that uses these files.
